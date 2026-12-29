// The issues and pulls handlers through the Domain's fetch: the route table matched, can() asked
// once, Acting built from its answer, one op. Tenant and the directory are fakes on the ports.
import { accountOf } from "../src/issues/outside.ts";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as RepoSql from "../src/repo/repo-sql.ts";
import * as SaidSql from "../src/said/said-sql.ts";
import * as Acts from "../src/acts/acts.ts";
import { actOf } from "./fixtures/acts.ts";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { unusedForks } from "./fixtures/forks-port.ts";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it, vi } from "vitest";
import { reads } from "@githost/directory/d1";
import { AGENT_IDS } from "@githost/directory/read";
import { TOKEN_PERMISSIONS, type Principal } from "@githost/lib/claims";
import type * as Inbox from "../src/inbox/inbox.ts";
import * as StreamOps from "../src/inbox/stream/stream-ops.ts";
import * as Issues from "../src/issues/issues.ts";
import type * as Merge from "../src/merge/merge.ts";
import type * as Pulls from "../src/pulls/pulls.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { RUN_HEADER } from "../src/repo/run.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import migrationWhenSaid from "../migrations/said/0007-when-said.sql";
import * as SaidClient from "../src/said/said-client.ts";
import * as SaidNamesOps from "../src/said/said-names-ops.ts";
import * as Said from "../src/said/said.ts";
import { SAID_ROUTES } from "../src/said/said-routes.ts";
import type * as Status from "../src/tenant/status/status.ts";
import { applyDirectory } from "./directory.ts";
import { expectFixtureAnswer } from "./domain-replay.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSecretsOps from "../src/ci/ci-secrets-ops.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import * as Rules from "./fixtures/rules.ts";
import * as Protection from "../src/protection/protection.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import * as MergeSql from "../src/merge/merge-sql.ts";
import * as MergeQueueSql from "../src/merge-queue/merge-queue-sql.ts";
import { MAX_REQUESTED } from "../src/pulls/pulls.ts";
import { CI_FIXTURES } from "./fixtures/ci.ts";
import { CI_RUN_FIXTURES, CI_RUNS_WORLD } from "./fixtures/ci-runs.ts";
import { PROTECTION_FIXTURES } from "./fixtures/protection.ts";
import { COLLAB_FIXTURES } from "./fixtures/collab.ts";
import { COMMITS_FIXTURES } from "./fixtures/commits.ts";
import { WATCHES_FIXTURES } from "./fixtures/watches.ts";
import { FORKS_FIXTURES } from "./fixtures/forks.ts";
import { OVERLAPS_FIXTURES } from "./fixtures/overlaps.ts";
import { ACCOUNTS, REPOS, type Caller } from "./fixtures/fixture.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { declared, ownRowsOf, rowsOf } from "./rows-of.ts";
import { OBJECT_ROUTES, OBJECT_ROWS } from "../src/routes.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { NO_JOBS } from "./fixtures/jobs-fake.ts";
import { NO_PLANNER } from "./fixtures/planner-fake.ts";
import { NO_BEACON } from "./fixtures/beacon-fake.ts";
import { NO_CROSS_REFS, NO_PROJECTS } from "./fixtures/cross-refs-fake.ts";
import { NO_WEBHOOKS } from "./fixtures/webhooks-fake.ts";
import { PLAIN_FACTS } from "./fixtures/facts.ts";

const OWNER = 11;
const OTHER = 22;
const MEMBER = 33;
/** An agent of OWNER's that owns a repository. */
const AGENT_OWNED = 44;

interface Fakes {
  readonly calls: string[];
  /** What the fake Inbox was delivered: `<accountId> <reason or look>`, in order. */
  readonly told: string[];
  /** Of those, whom the line only waits for: no wake, and no turn (`reach` "send"). */
  readonly waits: string[];
  readonly ports: Repo.Ports;
  /** Set to make the Tenant's team expansion throw. */
  readonly failing: { teams: boolean };
}

function fakes(
  roles: ReadonlyMap<number, Reach.RoleAnswer["role"]> = new Map(),
  /** The owner org's teams by slug, read at each call as a live Tenant would answer. */
  teams: ReadonlyMap<string, readonly number[]> = new Map(),
  /** An account's collaborator grant's ref patterns, when it has one. */
  scoped: ReadonlyMap<number, readonly string[]> = new Map(),
  /** Those the Tenant says can't be assigned here (everyone else can). */
  unassignable: ReadonlySet<number> = new Set(),
): Fakes {
  const calls: string[] = [];
  const told: string[] = [];
  const waits: string[] = [];
  const failing = { teams: false };
  return {
    calls,
    told,
    waits,
    failing,
    ports: {
      beacon: NO_BEACON,
      crossRefs: NO_CROSS_REFS,
      projectFacts: NO_PROJECTS,
      webhooks: NO_WEBHOOKS,
      forks: unusedForks,
      jobs: NO_JOBS,
      planner: NO_PLANNER,
      tenant: {
        // Only repo's check of whom a write names asks it (assignable, or people with a role for a review).
        roles: async (_t, body) => {
          if (body.assignable !== true && body.people !== true)
            throw new Error("no roles batch here");
          const only =
            body.assignable === true
              ? "assignable"
              : body.granted === true
                ? "granted people"
                : "people";
          calls.push(`${only} ${body.accounts.join(",")}`);
          return {
            roles: body.repos.flatMap((repoId) =>
              body.accounts
                .filter((accountId) => !unassignable.has(accountId))
                .map((accountId) => ({
                  repoId,
                  accountId,
                  role: "write" as const,
                })),
            ),
          };
        },
        role: async (_t, q) => {
          calls.push(`role ${String(q.accountId)}`);
          return {
            role: roles.get(q.accountId) ?? null,
            inside: (roles.get(q.accountId) ?? null) !== null,
            epoch: 1,
            refs: [...scoped]
              .filter(([id]) => id === q.accountId)
              .map(([accountId, patterns]) => ({
                accountId,
                login: "u" + String(accountId),
                patterns,
              })),
            paths: [],
            // Production's answer for an unrestricted agent (and ignored for a person).
            countsAs: null,
            named: false,
            blocked: false,
            cappedBy: null,
            version: 0,
            ended: false,
            stopped: null,
            teams: [],
            shutOut: false,
            org: false,
          };
        },
        standing: () => Promise.reject(new Error("no standing reads here")),
        reserve: async () => ({ ok: true, reservationId: "res-1" }),
        countImages: () => Promise.resolve(),
        chargeCi: () => Promise.resolve(),
        addAgentCi: () => Promise.resolve(),
        places: () => Promise.reject(new Error("no places here")),
        admitCi: () => Promise.resolve({ ok: true as const }),
        settle: async (_t, s) => {
          calls.push(`settle ${s.id}`);
        },
        usage: () =>
          Promise.resolve({
            limits: { unlimited: true as const, plan: "none" },
            usage: {
              storageBytes: 0,
              reservedBytes: 0,
              repoCount: 0,
              ciSeconds: 0,
              period: "",
              engineSeconds: 0,
            },
            warnings: [],
          }),
        teamIds: async () => [],
        owns: async () => false,
        madeBy: () => Promise.resolve(null),
        hasMember: async () => false,
        issueTypes: async () => [],
        approvers: async () => [],
        startable: async (_home, b) => ({
          states: b.agents.map(() => "could" as const),
        }),
        teamMembers: () => Promise.reject(new Error("unused")),
        expandTeams: async (_t, slugs, _actor, after) => {
          calls.push(
            `expandTeams ${slugs.join(",")}${after === 0 ? "" : " after " + String(after)}`,
          );
          if (failing.teams) throw new Error("the Tenant is down");
          const all = [...new Set(slugs.flatMap((l) => teams.get(l) ?? []))]
            .filter((id) => id > after)
            .sort((x, y) => x - y);
          const members = all.slice(0, 100);
          return {
            members,
            next: all.length > 100 ? (members.at(-1) ?? null) : null,
          };
        },
        deliver: async (_t, b) => ({
          acked: b.events.at(-1)?.seq ?? 0,
          refused: [],
        }),
        removeStatus: async (homeId, statusId, from) => {
          calls.push(
            `removeStatus ${String(homeId)}/${String(statusId)} r${String(from.repoId)} by ${String(from.by)}`,
          );
        },
        audit: () => Promise.resolve(),
        isPublic: async () => true,
        unlist: async (_t, repoId) => {
          calls.push(`unlist ${String(repoId)}`);
        },
      },
      engine: noEngine,
      inbox: {
        deliver: async (a, b) => {
          for (const { applied } of StreamOps.parse(b).events)
            if (applied?.kind === "delivery") {
              const line = `${String(a)} ${applied.delivery.look ? "look" : (applied.delivery.reason ?? "look")}`;
              told.push(line);
              if (applied.delivery.reach === "send") waits.push(line);
            }
          return { acked: b.events.at(-1)?.seq ?? 0, refused: [] };
        },
      },
      directory: {
        kin: () =>
          Promise.resolve({
            ids: new Map(),
            repos: [],
            movedFrom: [],
            parentOwners: [],
          }),
        claimWiki: () => Promise.reject(new Error("unused")),
        settle: () => Promise.reject(new Error("unused")),
        restore: async (repoId) => {
          calls.push(`restore ${String(repoId)}`);
        },
        wikiOf: async () => null,
        markDeleted: async (repoId) => {
          calls.push(`markDeleted ${String(repoId)}`);
        },
        release: async (repoId) => {
          calls.push(`release ${String(repoId)}`);
        },
        placeholders: () => Promise.resolve(new Map()),
        codeOwners: async () => ({ owner: null, ids: new Map() }),
        authors: async () => new Map(),
        logins: async () => new Map(),
        move: async () => "moved" as const,
        siteAdmins: () => Promise.resolve({ owner: null, ids: [] }),
        whoAct: () => Promise.resolve(new Set()),
        peopleOf: () => Promise.resolve([]),
        askHearers: () =>
          Promise.resolve({ owner: null, saver: null, people: [] }),
        takenNames: async () => new Set<string>(),
        ids: async () => new Map<string, number>(),
        rename: () => Promise.resolve("renamed" as const),
      },
    },
  };
}

const user = (id: number): Principal => ({
  kind: "user",
  id,
  login: "u" + String(id),
  owner: null,
  chain: [],
  token: null,
  grantVersion: null,
  credential: { kind: "signed-in" },
  session: null,
});

let next = 1000;

async function repo(
  visibility: Repo.Visibility,
  f: Fakes,
  /** The owner, when not OWNER: an agent's repository, whose payer stays OWNER. */
  ownerId = OWNER,
): Promise<{
  stub: DurableObjectStub<RepoDomain>;
  name: string;
  repoId: number;
}> {
  const repoId = next++;
  const name = "r" + String(repoId);
  const stub = env.RepoDomain.getByName(name) as DurableObjectStub<RepoDomain>;
  await runInDurableObject(stub, (instance: RepoDomain) => {
    instance.ports = f.ports;
  });
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + seal,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId,
      tenantId: OWNER,
      name: "web",
      visibility,
    }),
  });
  expect(made.status).toBe(201);
  return { stub, name, repoId };
}

async function as(id: number | null): Promise<Record<string, string>> {
  if (id === null) return {};
  const seal = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: user(id),
  });
  return { Authorization: "Bearer " + seal };
}

async function call(
  stub: DurableObjectStub<RepoDomain>,
  who: number | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const res = await stub.fetch("https://repo" + path, {
    method,
    headers: {
      ...(await as(who)),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const parsed: unknown = text === "" ? null : JSON.parse(text);
  return { status: res.status, body: parsed };
}

const A = "a".repeat(40);
const B = "b".repeat(40);

/** Run the object's alarms: what's due, and what that queues. One for later stays set, so not until none is. */
async function drained(stub: DurableObjectStub<RepoDomain>): Promise<void> {
  for (let i = 0; i < 10 && (await runDurableObjectAlarm(stub)); i++);
}

// A stopped agent's GET opens at this door alone (repo-domain.ts, canDecidesReads), which asks can()
// whether it may see the repository and refuses it: no route has to. One with the write role, which
// some reads take, and one the repository is hidden from.
describe("a stopped agent's reads", () => {
  it.each([
    ["public", "write", 403, '"agent-stopped"'],
    ["private", "write", 403, '"agent-stopped"'],
    ["private", null, 404, '"not-found"'],
  ] as const)(
    "are refused by every GET route of a %s repository (its role: %s), asked by itself or by a Worker for it",
    async (visibility, role, status, type) => {
      const { stub } = await repo(
        visibility,
        fakes(new Map(role === null ? [] : [[AGENT_IDS + 45, role]])),
      );
      const own = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...user(AGENT_IDS + 45),
          kind: "agent",
          login: "u11/scout",
          owner: OWNER,
          grantVersion: 0,
          stopped: { at: 5, by: "mona" },
        },
      });
      const keys: Readonly<Record<string, string>> = {
        api: TEST_KEYS.apiPrivate,
        auth: TEST_KEYS.authPrivate,
        repo: TEST_KEYS.repoPrivate,
      };
      const answered: string[] = [];
      let asked = 0;
      for (const route of OBJECT_ROUTES["RepoDomain"] ?? []) {
        if (route.method !== "GET") continue;
        const path = route.path
          .replace(/:\w+\(\\d\+\)/g, "1")
          .replace(/:oid\b/g, A)
          .replace(/:\w+/g, "x");
        for (const accepts of route.accepts) {
          let seal = own;
          if (accepts.kind === "service") {
            const [iss] = accepts.iss;
            const key = iss === undefined ? undefined : keys[iss];
            if (iss === undefined || key === undefined)
              throw new Error("no test key for " + String(iss));
            seal = await testSeal({
              iss,
              key,
              sub: { kind: "service", purpose: accepts.purpose, on: own },
            });
          } else if (accepts.kind !== "principal") continue;
          const res = await stub.fetch("https://repo" + path, {
            headers: { Authorization: "Bearer " + seal },
          });
          const text = await res.text();
          asked++;
          if (res.status !== status || !text.includes(type))
            answered.push(
              `${route.path} (${accepts.kind}): ${String(res.status)} ${text.slice(0, 120)}`,
            );
        }
      }
      expect(asked).toBeGreaterThan(200);
      expect(answered).toEqual([]);
    },
  );
});

describe("issues over HTTP", () => {
  it("lists what the caller follows newest first, and reads on below `next` (githost#1076)", async () => {
    const { stub } = await repo("public", fakes(new Map([[MEMBER, "write"]])));
    for (const n of [1, 2, 3, 4]) {
      const by = n === 3 ? MEMBER : OWNER;
      const opened = await call(stub, by, "POST", "/issues", {
        title: `Issue ${String(n)}`,
      });
      expect(opened.status).toBe(201);
    }
    const page = async (query: string) => {
      const { body } = await call(stub, OWNER, "GET", "/subscriptions" + query);
      const read = body as {
        subscriptions: readonly Issues.Subscription[];
        next: number | null;
      };
      return [read.subscriptions.map((x) => x.number), read.next];
    };
    expect(await page("?limit=2")).toEqual([[4, 2], 2]);
    expect(await page("?limit=2&before=2")).toEqual([[1], null]);
    expect(await page("")).toEqual([[4, 2, 1], null]);
  });

  it("opens, reads a page anonymously, keeps literals out of :number, and refuses a stranger's edit", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]));
    const { stub } = await repo("public", f);
    const opened = await call(stub, OWNER, "POST", "/issues", {
      title: "The header overlaps",
      body: "On 390 px.",
      labels: ["bug"],
    });
    expect(opened.status).toBe(201);
    const issue = opened.body as Issues.Val;
    expect(issue.labels.map((l) => l.name)).toEqual(["bug"]);
    expect(f.calls).toEqual([]);

    const page = await call(stub, null, "GET", "/issues/1/page");
    expect(page.status).toBe(200);
    const read = page.body as Issues.PageRead;
    expect(read.viewer.account).toBeNull();
    expect(read.viewer.can.comment.allowed).toBe(false);
    expect(read.labels.total).toBe(1);
    // Nobody signed in has no subscription; the page read carries the caller's own, and why.
    expect(read.viewer.subscription).toBeNull();
    const owners = (await call(stub, OWNER, "GET", "/issues/1/page"))
      .body as Issues.PageRead;
    expect(owners.viewer.subscription).toMatchObject({
      subscribed: true,
      reason: "author",
    });
    expect(
      (
        await call(stub, OWNER, "PUT", "/issues/1/subscription", {
          subscribed: false,
        })
      ).status,
    ).toBe(200);
    const after = (await call(stub, OWNER, "GET", "/issues/1/page"))
      .body as Issues.PageRead;
    expect(after.viewer.subscription).toMatchObject({
      subscribed: false,
      reason: "manual",
    });

    const commented = await call(stub, OTHER, "POST", "/issues/1/comments", {
      body: "Me too.",
    });
    expect(commented.status).toBe(201);
    const edit = await call(stub, OTHER, "PATCH", "/issues/1", {
      title: "Mine now",
    });
    expect(edit.status).toBe(403);

    expect(
      (await call(stub, OWNER, "PATCH", "/issues/1", { body: "Fixed." }))
        .status,
    ).toBe(200);
    const versions = await call(
      stub,
      OWNER,
      "GET",
      "/issues/versions?thing=issue/1/body",
    );
    expect(versions.status).toBe(200);
    expect((versions.body as { items: unknown[] }).items).toHaveLength(1);
    expect(
      (await call(stub, OWNER, "PATCH", "/issues/versions", {})).status,
    ).toBe(405);
    // A history holds what was replaced: only who may change the thing reads it (its author,
    // or triage and up, which a write member has).
    expect(
      (await call(stub, OTHER, "GET", "/issues/versions?thing=issue/1/body"))
        .status,
    ).toBe(404);
    expect(
      (await call(stub, MEMBER, "GET", "/issues/versions?thing=issue/1/body"))
        .status,
    ).toBe(200);
    // Each version holds the text it replaced, so a history can show it (githost#416).
    const listed = (versions.body as { items: { prior: string }[] }).items[0];
    expect(typeof listed?.prior).toBe("string");
    // And a version can be deleted from it, by who may read it, as GitHub's "Delete revision from
    // history": the replaced text is gone, and the repository stores that much less.
    const revision = { thingId: "issue/1/body", version: 1 };
    expect(
      (await call(stub, OTHER, "POST", "/issues/versions/delete", revision))
        .status,
    ).toBe(404);
    expect(
      (await call(stub, OWNER, "POST", "/issues/versions/delete", revision))
        .status,
    ).toBe(204);
    expect(
      (
        (await call(stub, OWNER, "GET", "/issues/versions?thing=issue/1/body"))
          .body as { items: unknown[] }
      ).items,
    ).toHaveLength(0);
    expect(
      (await call(stub, OWNER, "POST", "/issues/versions/delete", revision))
        .status,
    ).toBe(404);
    // What was deleted and can be restored, newest first, for triage (githost#735).
    for (const name of ["stale", "staler"]) {
      expect(
        (await call(stub, OWNER, "PUT", "/labels/" + name, { color: "ededed" }))
          .status,
      ).toBe(200);
      expect(
        (await call(stub, OWNER, "DELETE", "/labels/" + name)).status,
      ).toBe(204);
      // Two deletes in one millisecond would have no order.
      await new Promise((r) => setTimeout(r, 2));
    }
    const made = await call(stub, OWNER, "POST", "/milestones", {
      title: "Gone",
    });
    const gone = (made.body as { number: number }).number;
    expect(
      (await call(stub, OWNER, "DELETE", "/milestones/" + String(gone))).status,
    ).toBe(204);
    const labelsGone = await call(stub, OWNER, "GET", "/issues/deleted/labels");
    expect(labelsGone.status).toBe(200);
    expect(labelsGone.body).toMatchObject({
      items: [{ name: "staler" }, { name: "stale" }],
      more: false,
    });
    // Each says when it was deleted.
    const [later, earlier] = (
      labelsGone.body as { items: { deletedAt: number }[] }
    ).items;
    expect(later?.deletedAt).toBeGreaterThan(earlier?.deletedAt ?? Infinity);
    expect(
      (await call(stub, OWNER, "GET", "/issues/deleted/labels?limit=1")).body,
    ).toMatchObject({ items: [{ name: "staler" }], more: true });
    expect(
      (await call(stub, OWNER, "GET", "/issues/deleted/milestones")).body,
    ).toMatchObject({
      items: [{ number: gone, title: "Gone" }],
      more: false,
    });
    for (const what of ["labels", "milestones"])
      expect(
        (await call(stub, OTHER, "GET", "/issues/deleted/" + what)).status,
      ).toBe(403);
    expect((await call(stub, OWNER, "GET", "/issues/abc")).status).toBe(404);
    expect(
      (await call(stub, OWNER, "POST", "/issues", { title: 3 })).status,
    ).toBe(400);

    const like = await call(
      stub,
      null,
      "GET",
      "/issues/similar?title=Header+overlaps",
    );
    expect(like.body).toEqual({
      items: [{ number: 1, title: "The header overlaps", isPull: false }],
    } satisfies Issues.Similar);

    const list = await call(stub, null, "GET", "/issues?state=all");
    expect((list.body as Issues.List<Issues.Val>).counts).toEqual({
      open: 1,
      closed: 0,
    });
    // By its labels: the issue with every one asked, however many are.
    const labeled = async (names: readonly string[]): Promise<number[]> => {
      const found = await call(
        stub,
        null,
        "GET",
        "/issues?labels=" + names.join(","),
      );
      return (found.body as Issues.List<Issues.Val>).items.map((i) => i.number);
    };
    expect(await labeled(["Bug"])).toEqual([1]);
    expect(await labeled(["bug", "header"])).toEqual([]);
    expect(await labeled(Array.from({ length: 101 }, () => "bug"))).toEqual([
      1,
    ]);
    const facts = await call(
      stub,
      null,
      "GET",
      "/issues/link-facts?numbers=1,2",
    );
    expect(facts.body).toEqual({ issues: [{ number: 1, pull: false }] });
  });
});

describe("who reacted, for a page of issues and comments (githost#614)", () => {
  it("names the first people behind each reaction and the caller's own, and nothing on what's gone", async () => {
    const { stub } = await repo("public", fakes(new Map([[MEMBER, "write"]])));
    const say = async (path: string, body: unknown) =>
      (await call(stub, OWNER, "POST", path, body)).body;
    await say("/issues", { title: "One" });
    await say("/issues", { title: "Two" });
    const comment = async (on: number) =>
      (
        (await say("/issues/" + String(on) + "/comments", {
          body: "Hello",
        })) as Issues.CommentVal
      ).commentId;
    const kept = await comment(1);
    const deleted = await comment(1);
    const hidden = await comment(2);
    for (const path of [
      "/issues/1",
      "/issues/comments/" + String(kept),
      "/issues/comments/" + String(deleted),
      "/issues/comments/" + String(hidden),
    ])
      for (const who of [OWNER, MEMBER])
        await call(stub, who, "POST", path + "/reactions", {
          content: "heart",
        });
    await call(stub, MEMBER, "POST", "/issues/1/reactions", {
      content: "eyes",
    });
    await call(stub, OWNER, "DELETE", "/issues/comments/" + String(deleted));
    await call(stub, OWNER, "DELETE", "/issues/2");
    const path =
      "/issues/reactors?issues=1,2&comments=" +
      [kept, deleted, hidden].join(",");
    const read = async (who: number | null, most: number) =>
      (await call(stub, who, "GET", path + "&most=" + String(most)))
        .body as Issues.Reactors;
    const all = await read(MEMBER, 10);
    const told = all.items.map((i) => [
      i.subject,
      i.subjectId,
      i.content,
      i.people.map((p) => p.account).toSorted((a, b) => a - b),
    ]);
    const both = [OWNER, MEMBER].toSorted((a, b) => a - b);
    expect(told).toHaveLength(3);
    expect(told).toEqual(
      expect.arrayContaining([
        ["issue", 1, "heart", both],
        ["issue", 1, "eyes", [MEMBER]],
        ["issue-comment", kept, "heart", both],
      ]),
    );
    expect(all.mine).toHaveLength(3);
    const one = await read(null, 1);
    expect(one.items.map((i) => i.people.length)).toEqual([1, 1, 1]);
    expect(one.mine).toEqual([]);
    // The caller's own alone, as a query that asks only that.
    const own = await read(MEMBER, 0);
    expect(own.items).toEqual([]);
    expect(own.mine).toHaveLength(3);
    expect((await call(stub, OWNER, "GET", path + "&most=1000")).status).toBe(
      400,
    );
  });
});

describe("what a read of who reacted may say, and what it costs (githost#614)", () => {
  it("answers a token that reads issues or pull requests alone with that half, and one that reads neither with a refusal", async () => {
    const { stub, repoId } = await repo("private", fakes(new Map()));
    await call(stub, OWNER, "POST", "/issues", { title: "It breaks" });
    await call(stub, OWNER, "POST", "/pulls", {
      title: "The fix",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const comments: number[] = [];
    for (const n of [1, 2]) {
      const said = await call(
        stub,
        OWNER,
        "POST",
        "/issues/" + String(n) + "/comments",
        { body: "Hello" },
      );
      const { commentId } = said.body as Issues.CommentVal;
      comments.push(commentId);
      for (const on of [
        "/issues/" + String(n),
        "/issues/comments/" + String(commentId),
      ])
        await call(stub, OWNER, "POST", on + "/reactions", {
          content: "heart",
        });
    }
    const read = async (
      scopes: Readonly<Record<string, "read" | "write">>,
    ): Promise<{ status: number; body: unknown }> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...user(OWNER),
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
      const res = await stub.fetch(
        "https://repo/issues/reactors?most=1&issues=1,2&comments=" +
          comments.join(","),
        { headers: { Authorization: "Bearer " + seal } },
      );
      return { status: res.status, body: await res.json() };
    };
    const [onIssue, onPull] = comments;
    for (const [scopes, number, comment] of [
      [{ issues: "read" }, 1, onIssue],
      [{ pull_requests: "read" }, 2, onPull],
    ] as const) {
      const { body } = await read(scopes);
      const { items, mine } = body as Issues.Reactors;
      for (const half of [items, mine])
        expect(half.map((i) => [i.subject, i.subjectId])).toEqual([
          ["issue", number],
          ["issue-comment", comment],
        ]);
    }
    expect((await read({ contents: "read" })).status).toBe(403);
  });

  it("names 2000 people at most on the busiest page, within the rows it declares, and seeks a rare reaction", async () => {
    const { stub } = await repo("public", fakes(new Map()));
    await call(stub, OWNER, "POST", "/issues", { title: "Busy" });
    const ids: number[] = [];
    for (let i = 0; i < 100; i++)
      ids.push(
        (
          (
            await call(stub, OWNER, "POST", "/issues/1/comments", {
              body: "Comment " + String(i),
            })
          ).body as Issues.CommentVal
        ).commentId,
      );
    // Every reaction on each comment, by OWNER and 11 others; and on the issue 3000 hearts and one 👀.
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 11) " +
            "INSERT INTO reactions (subject_kind, subject_id, account_id, content, at) " +
            "SELECT 'issue-comment', c.value, CASE i WHEN 0 THEN ? ELSE 5000 + i END, r.value, i " +
            "FROM json_each(?) c, json_each(?) r, n",
          OWNER,
          JSON.stringify(ids),
          JSON.stringify(Issues.REACTIONS),
        );
        state.storage.sql.exec(
          "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 2999) " +
            "INSERT INTO reactions (subject_kind, subject_id, account_id, content, at) SELECT 'issue', 1, 9000 + i, 'heart', i FROM n",
        );
        state.storage.sql.exec(
          "INSERT INTO reactions (subject_kind, subject_id, account_id, content, at) VALUES ('issue', 1, 5001, 'eyes', 9999)",
        );
      },
    );
    const asking = async (path: string) => {
      let body: unknown;
      const used = await rowsOf(stub, async () => {
        const r = await call(stub, OWNER, "GET", path);
        expect(r.status).toBe(200);
        body = r.body;
      });
      return { body, read: used.read };
    };
    const routes = OBJECT_ROUTES["RepoDomain"] ?? [];
    const floor = OBJECT_ROWS["RepoDomain"]?.request ?? { read: 0, written: 0 };
    const most = declared(routes, "GET", "/issues/reactors");
    const busy = await asking(
      "/issues/reactors?most=10&comments=" + ids.join(","),
    );
    const { items, mine } = busy.body as Issues.Reactors;
    expect(items.reduce((n, i) => n + i.people.length, 0)).toBe(2000);
    expect(mine).toHaveLength(800);
    expect(busy.read).toBeLessThanOrEqual(most.read + floor.read);
    // The declared figure is this one's, and not far above it.
    expect(busy.read).toBeGreaterThan(most.read / 2);
    const rare = await asking("/issues/reactors?most=10&issues=1");
    expect(rare.read).toBeLessThan(60);
    const listed = await asking("/issues/1/reactions?content=eyes");
    expect((listed.body as { items: unknown[] }).items).toHaveLength(1);
    expect(listed.read).toBeLessThan(30);
  });
});

describe("deleting an issue (githost#551)", () => {
  it("takes it out of its owner's search and lists, and a restore puts it back with its text", async () => {
    const base = fakes(new Map());
    const sent: Record<string, unknown>[] = [];
    const f: Fakes = {
      ...base,
      ports: {
        ...base.ports,
        tenant: {
          ...base.ports.tenant,
          deliver: (tenantId, batch) => {
            sent.push(...batch.events.map((e) => ({ ...e })));
            return base.ports.tenant.deliver(tenantId, batch);
          },
        },
      },
    };
    const { stub, repoId } = await repo("public", f);
    await call(stub, OWNER, "POST", "/issues", {
      title: "A secret in the title",
      body: "And a token in the body.",
    });
    await call(stub, OWNER, "POST", "/issues/1/comments", {
      body: "Quoting the token.",
    });
    await drained(stub);

    sent.length = 0;
    await call(stub, OWNER, "DELETE", "/issues/1");
    await drained(stub);
    expect(sent).toContainEqual(
      expect.objectContaining({ type: "review/removed", repoId, number: 1 }),
    );
    expect(sent.map((e) => e["type"])).not.toContain("review/upsert");
    // Nothing the delete sends carries what was deleted.
    expect(JSON.stringify(sent)).not.toMatch(/secret|token/);

    sent.length = 0;
    await call(stub, OWNER, "POST", "/issues/1/restore");
    await drained(stub);
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "review/upsert",
        entry: expect.objectContaining({
          number: 1,
          title: "A secret in the title",
        }) as unknown,
        text: {
          body: "And a token in the body.",
          comments: "Quoting the token.",
        },
      }),
    );

    // Deleted for good, the Tenant is told so, to clear what it kept.
    await call(stub, OWNER, "DELETE", "/issues/1");
    await drained(stub);
    sent.length = 0;
    await call(stub, OWNER, "POST", "/issues/1/purge");
    for (let i = 0; i < 10; i++) await drained(stub);
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "review/removed",
        number: 1,
        purged: true,
      }),
    );
  });

  it("tells every Inbox it ever wrote to that the issue is gone, back, or gone for good, and takes back what it said of others", async () => {
    const base = fakes(new Map([[MEMBER, "write"]]));
    const sent: { readonly to: number; readonly d: Inbox.Delivery }[] = [];
    const f: Fakes = {
      ...base,
      ports: {
        ...base.ports,
        inbox: {
          deliver: async (to, batch) => {
            for (const { applied } of StreamOps.parse(batch).events)
              if (applied?.kind === "delivery")
                sent.push({ to, d: applied.delivery });
            return { acked: batch.events.at(-1)?.seq ?? 0, refused: [] };
          },
        },
      },
    };
    const { stub } = await repo("public", f);
    const open = (body: object) => call(stub, OWNER, "POST", "/issues", body);
    // MEMBER follows #1 alone, and OTHER only #2: what #1's words said of #2 is on OTHER's line.
    await open({
      title: "A secret title",
      body: "For @u33",
      mentions: [MEMBER],
    });
    await open({ title: "Another", body: "", mentions: [] });
    await call(stub, OTHER, "POST", "/issues/2/comments", { body: "Mine." });
    await call(stub, OWNER, "PATCH", "/issues/1", {
      body: "The secret breaks #2",
    });
    // More than a page of comments that name it.
    for (let i = 0; i < 30; i++)
      await call(stub, OWNER, "POST", "/issues/1/comments", {
        body: "And a secret again in #2, " + String(i),
      });
    await drained(stub);
    const quoted = (): string[] =>
      sent
        .filter((x) => x.to === OTHER)
        .flatMap((x) =>
          Object.entries(x.d.state?.now ?? {}).flatMap(([k, v]) =>
            k.startsWith("referenced:") ? [k + (v === "" ? " gone" : "")] : [],
          ),
        );
    const said = quoted();
    expect(said.length).toBeGreaterThan(0);
    // An Inbox told once of something no row here remembers, among more than a page of them.
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec(
        "WITH RECURSIVE n (id) AS (SELECT 5000 UNION ALL SELECT id + 1 FROM n WHERE id < 5149) " +
          "INSERT INTO inboxes_told (account_id) SELECT id FROM n",
      );
    });

    /** What each Inbox was told #1 stands as, then a check that nothing sent has its words. */
    const told = (): Map<string, number[]> => {
      const by = new Map<string, number[]>();
      for (const { to, d } of sent)
        if (d.stands !== undefined) {
          expect(d).toMatchObject({
            subject: { type: "Issue", number: 1, title: "" },
            reason: null,
          });
          by.set(d.stands, [...(by.get(d.stands) ?? []), to]);
        }
      return by;
    };
    const everyone = [
      OWNER,
      OTHER,
      MEMBER,
      ...Array.from({ length: 150 }, (_, i) => 5000 + i),
    ];
    sent.length = 0;
    await call(stub, OWNER, "DELETE", "/issues/1");
    await drained(stub);
    expect(told()).toEqual(new Map([["deleted", everyone]]));
    expect(quoted()).toEqual([...new Set(said)].map((k) => k + " gone"));
    expect(JSON.stringify(sent)).not.toContain("secret");

    sent.length = 0;
    await call(stub, OWNER, "POST", "/issues/1/restore");
    await drained(stub);
    expect(told()).toEqual(new Map([["restored", everyone]]));

    await call(stub, OWNER, "DELETE", "/issues/1");
    await drained(stub);
    sent.length = 0;
    await call(stub, OWNER, "POST", "/issues/1/purge");
    for (let i = 0; i < 10; i++) await drained(stub);
    expect(told()).toEqual(new Map([["purged", everyone]]));
  });

  it("hides it from an admin's delete, restores it as it was, and purges it for good, its number kept", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]));
    const { stub } = await repo("public", f);
    await call(stub, OWNER, "POST", "/issues", {
      title: "A secret in the title",
      body: "And a token in the body.",
      labels: ["bug"],
    });
    await call(stub, OWNER, "POST", "/issues", { title: "Another" });
    const commented = await call(stub, MEMBER, "POST", "/issues/1/comments", {
      body: "Quoting the token.",
    });
    const comment = (commented.body as Issues.CommentVal).commentId;
    const count = (sql: string) =>
      runInDurableObject(
        stub,
        (_i, state) => state.storage.sql.exec<{ n: number }>(sql).one().n,
      );

    // Only an admin deletes, and never a pull request's issue part.
    expect((await call(stub, MEMBER, "DELETE", "/issues/1")).status).toBe(403);
    const deleted = await call(stub, OWNER, "DELETE", "/issues/1");
    expect(deleted.status).toBe(200);
    expect(deleted.body).toMatchObject({
      number: 1,
      deletedBy: OWNER,
      purged: false,
    });

    // Gone from every read at once: 410 for it, out of the list and the repository's comments,
    // its comment unread, and a write to it refused.
    const gone = await call(stub, OTHER, "GET", "/issues/1");
    expect(gone).toMatchObject({
      status: 410,
      body: { message: "This issue was deleted" },
    });
    expect(
      (await call(stub, OWNER, "PATCH", "/issues/1", { title: "x" })).status,
    ).toBe(410);
    const listed = (await call(stub, OWNER, "GET", "/issues?state=all"))
      .body as {
      readonly items: readonly Issues.Val[];
    };
    expect(listed.items.map((i) => i.number)).toEqual([2]);
    expect(
      (await call(stub, OWNER, "GET", "/issues/comments/" + String(comment)))
        .status,
    ).toBe(404);
    expect(
      JSON.stringify((await call(stub, OWNER, "GET", "/issues/comments")).body),
    ).not.toContain("Quoting");
    // Its number is never given again.
    expect(
      (
        (await call(stub, OWNER, "POST", "/issues", { title: "Next" }))
          .body as Issues.Val
      ).number,
    ).toBe(3);

    // An admin brings it back as it was, comment and label too.
    const restored = await call(stub, OWNER, "POST", "/issues/1/restore");
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({
      number: 1,
      title: "A secret in the title",
      comments: 1,
    });
    expect(
      (
        (await call(stub, OTHER, "GET", "/issues/1")).body as Issues.Val
      ).labels.map((l) => l.name),
    ).toEqual(["bug"]);
    expect(
      (await call(stub, OWNER, "GET", "/issues/comments/" + String(comment)))
        .status,
    ).toBe(200);

    // Deleted again, a person purges it now: the sweep takes its text, and it stays deleted for good.
    await call(stub, OWNER, "DELETE", "/issues/1");
    expect((await call(stub, MEMBER, "POST", "/issues/1/purge")).status).toBe(
      403,
    );
    expect((await call(stub, OWNER, "POST", "/issues/1/purge")).status).toBe(
      200,
    );
    // Final the moment it's asked: nobody restores it while the sweep has yet to run.
    expect((await call(stub, OWNER, "POST", "/issues/1/restore")).status).toBe(
      410,
    );
    await drained(stub);
    expect(
      await count("SELECT COUNT(*) AS n FROM issue_comments WHERE number = 1"),
    ).toBe(0);
    expect(
      await count("SELECT COUNT(*) AS n FROM issue_events WHERE number = 1"),
    ).toBe(0);
    expect(
      await count("SELECT COUNT(*) AS n FROM issue_labels WHERE number = 1"),
    ).toBe(0);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM issues_versions WHERE thing_id LIKE 'issue/1/%' OR thing_id = 'comment/" +
          String(comment) +
          "'",
      ),
    ).toBe(0);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM issues_hidden WHERE number = 1 AND row IS NULL",
      ),
    ).toBe(1);
    expect(
      (await call(stub, OWNER, "GET", "/issues/1/deleted")).body,
    ).toMatchObject({ purged: true, restorableUntil: null });
    expect((await call(stub, OWNER, "POST", "/issues/1/restore")).status).toBe(
      410,
    );
    expect((await call(stub, OTHER, "GET", "/issues/1")).status).toBe(410);

    // The audit log says who did each, and never what it said.
    const audited = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql
        .exec<{ entry: string }>(
          "SELECT entry FROM audit_log WHERE json_extract(entry, '$.what') = 'issue' ORDER BY seq",
        )
        .toArray()
        .map((r) => r.entry),
    );
    expect(audited).toHaveLength(4);
    expect(audited.join("")).not.toContain("secret");
  });
});

describe("the program a person acted through (githost#112)", () => {
  /** Headers for OWNER's personal token named "agent-programs". */
  async function throughProgram(): Promise<Record<string, string>> {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...user(OWNER),
        credential: {
          kind: "token",
          id: "t-1",
          expiresAt: null,
          via: "agent-programs",
          viaApp: 4242,
        },
      },
    });
    return {
      Authorization: "Bearer " + seal,
      "Content-Type": "application/json",
    };
  }

  it("is kept on what they write and do through it, and on nothing they do themselves", async () => {
    const f = fakes(new Map());
    const { stub } = await repo("public", f);
    const opened = await stub.fetch("https://repo/issues", {
      method: "POST",
      headers: await throughProgram(),
      body: JSON.stringify({ title: "Keep the sandbox", body: "" }),
    });
    expect(opened.status).toBe(201);
    // The token's app id, as auth puts it in the seal: the same for every act through it.
    const viaApp = 4242;
    expect((await opened.json<Issues.Val>()).author).toEqual({
      accountId: OWNER,
      ownerId: null,
      via: "agent-programs",
      viaApp,
    });
    const programs = await stub.fetch("https://repo/issues/1/comments", {
      method: "POST",
      headers: await throughProgram(),
      body: JSON.stringify({ body: "From the program." }),
    });
    expect(programs.status).toBe(201);
    await programs.body?.cancel();
    expect(
      (await call(stub, OWNER, "POST", "/issues/1/comments", { body: "Mine." }))
        .status,
    ).toBe(201);
    const closed = await stub.fetch("https://repo/issues/1", {
      method: "PATCH",
      headers: await throughProgram(),
      body: JSON.stringify({ state: "closed" }),
    });
    expect(closed.status).toBe(200);
    await closed.body?.cancel();
    const read = (await call(stub, OWNER, "GET", "/issues/1/page"))
      .body as Issues.PageRead;
    expect(accountOf(read.issue.author).via).toBe("agent-programs");
    expect(accountOf(read.issue.author).viaApp).toBe(viaApp);
    expect(
      read.timeline.head.map((item) =>
        item.kind === "comment"
          ? [
              "comment",
              item.comment.body,
              accountOf(item.comment.author).via ?? null,
            ]
          : [
              "event",
              item.event.data.event,
              item.event.actor === null
                ? null
                : (accountOf(item.event.actor).via ?? null),
            ],
      ),
    ).toEqual([
      ["comment", "From the program.", "agent-programs"],
      ["comment", "Mine.", null],
      ["event", "closed", "agent-programs"],
    ]);
  });
});

describe("the session an agent wrote in (githost#127)", () => {
  it("is on every read of an issue and its comments for whoever may open it, and on none for anyone else", async () => {
    const scout = AGENT_IDS + 127;
    const { stub } = await repo("public", fakes(new Map([[scout, "write"]])));
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...user(scout),
        kind: "agent",
        login: "u11/scout",
        owner: OWNER,
        chain: [OWNER],
        grantVersion: 0,
        session: "s-127",
      },
    });
    const write = async (path: string, body: unknown): Promise<void> => {
      const res = await stub.fetch("https://repo" + path, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      expect([path, res.status]).toEqual([path, 201]);
      await res.body?.cancel();
    };
    await write("/issues", { title: "Keep the sandbox", body: "" });
    await write("/issues/1/comments", { body: "I chose the slower way." });
    const reads = [
      ["/issues/1", 1],
      ["/issues/1/page", 2],
      ["/issues/1/comments", 1],
      ["/issues/1/comments?last=5", 1],
      ["/issues/comments", 1],
      ["/issues/comments/1", 1],
    ] as const;
    for (const [path, times] of reads) {
      const seen = async (who: number | null): Promise<number> => {
        const { status, body } = await call(stub, who, "GET", path);
        expect([path, status]).toEqual([path, 200]);
        return JSON.stringify(body).split('"session":"s-127"').length - 1;
      };
      expect([path, await seen(OWNER)]).toEqual([path, times]);
      expect([path, await seen(null)]).toEqual([path, 0]);
    }
  });
});

describe("cross-references over HTTP", () => {
  it("takes another Repo's cross-reference on repo's own claim only, and 404s an issue that isn't here", async () => {
    const f = fakes(new Map());
    const { stub } = await repo("public", f);
    const opened = await call(stub, OWNER, "POST", "/issues", { title: "T" });
    expect(opened.status).toBe(201);
    const source = {
      repoId: 900,
      number: 7,
      isPull: false,
      said: {
        title: "Wire it up",
        sentence: "Wire it up as acme/self#1 says.",
      },
    };
    const from = async (purpose: string): Promise<Record<string, string>> => ({
      Authorization:
        "Bearer " +
        (await testSeal({
          iss: "repo",
          key: TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose, anonymous: true },
        })),
      "Content-Type": "application/json",
    });
    const post = async (
      headers: Record<string, string>,
      n: number,
    ): Promise<number> => {
      const res = await stub.fetch(
        "https://repo/issues/" + String(n) + "/cross-references",
        { method: "POST", headers, body: JSON.stringify(source) },
      );
      await res.arrayBuffer();
      return res.status;
    };
    expect([
      await post(await from("cross-reference"), 1),
      await post(await from("cross-reference"), 99),
      await post(await from("fork"), 1),
      await post(
        { ...(await as(OWNER)), "Content-Type": "application/json" },
        1,
      ),
    ]).toEqual([204, 404, 401, 401]);
  });

  it("records a public source's writer as the reference's actor, and a private one's as no one; being the actor confers nothing here", async () => {
    // A private target, and a writer (OTHER) with no access to it.
    const f = fakes(new Map());
    const { stub } = await repo("private", f);
    expect(
      (await call(stub, OWNER, "POST", "/issues", { title: "T" })).status,
    ).toBe(201);
    const headers = {
      Authorization:
        "Bearer " +
        (await testSeal({
          iss: "repo",
          key: TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose: "cross-reference", anonymous: true },
        })),
      "Content-Type": "application/json",
    };
    const post = async (source: unknown): Promise<number> => {
      const res = await stub.fetch("https://repo/issues/1/cross-references", {
        method: "POST",
        headers,
        body: JSON.stringify(source),
      });
      await res.arrayBuffer();
      return res.status;
    };
    const by = { accountId: OTHER, ownerId: null };
    expect(
      await post({
        repoId: 900,
        number: 7,
        isPull: false,
        said: { title: "Wire it up", sentence: "As acme/self#1 says." },
        by,
      }),
    ).toBe(204);
    // A private source sends no words, and a writer sent beside none is not taken.
    expect(await post({ repoId: 901, number: 8, isPull: false, by })).toBe(204);
    const actors = await runInDurableObject(
      stub,
      (_i, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ actor_id: number | null }>(
            "SELECT actor_id FROM issue_events WHERE event = 'cross-referenced' ORDER BY event_id",
          )
          .toArray()
          .map((r) => r.actor_id),
    );
    expect(actors).toEqual([OTHER, null]);
    // The writer is only left out: no subscription here, and nothing told them.
    await drained(stub);
    const subscribed = await runInDurableObject(
      stub,
      (_i, state: DurableObjectState) =>
        state.storage.sql
          .exec("SELECT 1 FROM issue_subscriptions WHERE account_id = ?", OTHER)
          .toArray().length,
    );
    expect(subscribed).toBe(0);
    expect(f.told.filter((t) => t.startsWith(String(OTHER) + " "))).toEqual([]);
  });
});

describe("team mentions over HTTP", () => {
  it("tells who's on a mentioned team at the write, a member who just joined included, in one call", async () => {
    const team = [OTHER];
    const f = fakes(new Map(), new Map([["core", team]]));
    const { stub } = await repo("public", f);
    const opened = await call(stub, OWNER, "POST", "/issues", {
      title: "Ask @acme/core",
      mentionedTeams: ["core", "nobody"],
    });
    expect(opened.status).toBe(201);
    // MEMBER joins the team; the next mention reaches them, with no copy to go stale.
    team.push(MEMBER);
    const commented = await call(stub, OWNER, "POST", "/issues/1/comments", {
      body: "@acme/core, again",
      mentions: [OTHER],
      mentionedTeams: ["core"],
    });
    expect(commented.status).toBe(201);
    // A text that names no team costs no call.
    await call(stub, OTHER, "POST", "/issues/1/comments", { body: "Here." });
    expect(f.calls.filter((c) => c.startsWith("expandTeams"))).toEqual([
      "expandTeams core,nobody",
      "expandTeams core",
    ]);
    await drained(stub);
    // Each Inbox's stream drains on its own, so the order across them is the alarm's.
    expect([...f.told].sort()).toEqual(
      [
        // Opened: the team; the author opened it, so has a look.
        `${String(OTHER)} team_mention`,
        `${String(OWNER)} look`,
        // A person mentioned by name is told it as a mention, not again as the team's; the
        // member who just joined is told as the team's.
        `${String(OTHER)} mention`,
        `${String(MEMBER)} team_mention`,
        `${String(OWNER)} look`,
        // A reply with no mentions tells the author.
        `${String(OWNER)} comment`,
        `${String(OTHER)} look`,
      ].sort(),
    );
    // Past ten teams, the rest are left out (main's readersOf), and the write goes ahead.
    f.calls.length = 0;
    const many = await call(stub, OWNER, "POST", "/issues/1/comments", {
      body: "Everyone",
      mentionedTeams: Array.from({ length: 12 }, (_, i) => "t" + String(i)),
    });
    expect(many.status).toBe(201);
    expect(f.calls.filter((c) => c.startsWith("expandTeams"))).toEqual([
      "expandTeams " +
        Array.from({ length: 10 }, (_, i) => "t" + String(i)).join(","),
    ]);
  });

  it("lets a proposal's author apply suggestions only while they may push it again", async () => {
    const roles = new Map<number, Reach.RoleAnswer["role"]>([
      [MEMBER, "write"],
    ]);
    const f = fakes(roles);
    let blocked = false;
    const { stub, repoId } = await repo("public", {
      ...f,
      ports: {
        ...f.ports,
        tenant: {
          ...f.ports.tenant,
          role: async (t, q) => ({
            ...(await f.ports.tenant.role(t, q)),
            blocked,
          }),
        },
      },
    });
    const opened = await call(stub, MEMBER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    expect(opened.status).toBe(201);
    // As a push to refs/for leaves it: a topic, and no branch.
    await runInDurableObject(stub, (_i: RepoDomain, state) => {
      state.storage.sql.exec("UPDATE pulls SET topic = 'wrap'");
    });
    const apply = async (): Promise<number> =>
      (
        await call(stub, MEMBER, "POST", "/pulls/1/suggestions", {
          comments: [999],
        })
      ).status;
    // Allowed, and there's no such comment.
    expect(await apply()).toBe(404);
    blocked = true;
    expect(await apply()).toBe(403);
    blocked = false;
    roles.set(MEMBER, "read");
    expect(await apply()).toBe(403);
  });

  it("tells a team from an edit that adds it, a pull request, a review's parts and a line comment, never from a draft", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]), new Map([["core", [OTHER]]]));
    const { stub, repoId } = await repo("public", f);
    /** One write by `who`, the team's expansions it asked for, and how many it told. */
    const tells = async (
      who: number,
      method: string,
      path: string,
      body: unknown,
    ) => {
      f.calls.length = 0;
      f.told.length = 0;
      const { status } = await call(stub, who, method, path, body);
      // Bounded: a pull's mergeability, with no engine here, is asked again and again.
      for (let i = 0; i < 4; i++) await runDurableObjectAlarm(stub);
      return {
        status,
        asked: f.calls.filter((c) => c.startsWith("expandTeams")),
        told: f.told.filter((t) => t.endsWith("team_mention")),
      };
    };
    const once = {
      asked: ["expandTeams core"],
      told: [`${String(OTHER)} team_mention`],
    };
    const none = { asked: [], told: [] };
    const named = { body: "@acme/core, look", mentionedTeams: ["core"] };

    expect(
      await tells(OWNER, "POST", "/issues", { title: "Wrap", body: "Later" }),
    ).toEqual({ status: 201, ...none });
    expect(await tells(OWNER, "PATCH", "/issues/1", named)).toEqual({
      status: 200,
      ...once,
    });
    // Already mentioned there: touching the text again tells no one twice.
    expect(
      await tells(OWNER, "PATCH", "/issues/1", {
        ...named,
        body: "@acme/core, look again",
      }),
    ).toEqual({ status: 200, ...none });

    expect(
      await tells(OWNER, "POST", "/pulls", {
        title: "Wrap the header",
        head: { ref: "wrap", oid: B, repoId },
        base: { ref: "main", oid: A, repoId },
        ...named,
      }),
    ).toEqual({ status: 201, ...once });
    expect(
      await tells(OWNER, "POST", "/pulls", {
        title: "Wrap the footer",
        head: { ref: "wrap2", oid: B, repoId },
        base: { ref: "main", oid: A, repoId },
      }),
    ).toEqual({ status: 201, ...none });
    expect(await tells(OWNER, "PATCH", "/pulls/3", named)).toEqual({
      status: 200,
      ...once,
    });

    const line = { path: "a.ts", line: 1, ...named };
    // A team named in the summary and a comment is asked for, and told, once.
    expect(
      await tells(MEMBER, "POST", "/pulls/2/reviews", {
        event: "COMMENT",
        ...named,
        comments: [line],
      }),
    ).toEqual({ status: 201, ...once });
    expect(await tells(MEMBER, "POST", "/pulls/2/comments", line)).toEqual({
      status: 201,
      ...once,
    });

    // A draft tells no one until it's submitted.
    expect(
      await tells(MEMBER, "POST", "/pulls/2/reviews", {
        comments: [{ path: "a.ts", line: 1, body: named.body }],
      }),
    ).toEqual({ status: 201, ...none });
    expect(
      await tells(MEMBER, "POST", "/pulls/2/reviews/pending/events", {
        event: "COMMENT",
        mentionedTeams: ["core"],
      }),
    ).toEqual({ status: 200, ...once });
  });

  it.each([
    ["a person's agent", false, [`${String(OWNER)} asks`]],
    [
      "an organization's agent",
      true,
      [`${String(OWNER)} asks`, `${String(MEMBER)} asks`],
    ],
  ])(
    "sends %s what its own person writes on its pull request without naming it (githost#1062)",
    async (_whose, org, expected) => {
      const AGENT = AGENT_IDS + 7;
      const f = fakes(
        new Map([
          [AGENT, "write"],
          [MEMBER, "write"],
        ]),
      );
      const { stub, repoId } = await repo("public", {
        ...f,
        ports: {
          ...f.ports,
          tenant: {
            ...f.ports.tenant,
            role: async (t, q) => ({
              ...(await f.ports.tenant.role(t, q)),
              org,
            }),
          },
        },
      });
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...user(AGENT),
          kind: "agent",
          owner: OWNER,
          chain: [OWNER],
          grantVersion: 0,
        },
      });
      const opened = await stub.fetch("https://repo/pulls", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          title: "Tides",
          head: { ref: "tides", oid: B, repoId },
          base: { ref: "main", oid: A, repoId },
        }),
      });
      expect(opened.status).toBe(201);
      await drained(stub);
      const asks: string[] = [];
      for (const who of [OWNER, MEMBER, OTHER])
        for (const [path, words] of [
          ["/issues/1/comments", { body: "How do I try it?" }],
          ["/pulls/1/comments", { body: "Why?", path: "a.ts", line: 1 }],
        ] as const) {
          f.told.length = 0;
          const said = await call(stub, who, "POST", path, words);
          expect(said.status).toBe(201);
          await drained(stub);
          if (f.told.includes(`${String(AGENT)} answered_you`))
            asks.push(`${String(who)} asks`);
        }
      expect(asks).toEqual(expected.flatMap((a) => [a, a]));
    },
  );

  it("wakes an agent assigned to an issue for whoever gave it the issue, and for nobody else's comment or one that names another (githost#1106)", async () => {
    const MINE = AGENT_IDS + 7;
    const THEIRS = AGENT_IDS + 8;
    const f = fakes(
      new Map([
        [MINE, "write"],
        [THEIRS, "write"],
        [MEMBER, "write"],
      ]),
    );
    const { stub } = await repo("public", f);
    const done = async (
      who: number,
      method: string,
      path: string,
      body: unknown,
    ): Promise<string[]> => {
      f.told.length = 0;
      f.waits.length = 0;
      expect((await call(stub, who, method, path, body)).status).toBeLessThan(
        300,
      );
      await drained(stub);
      return (
        f.told
          // Of the agents, and not that a copy is to be read again.
          .filter((t) => /^\d{8,} (?!look$)/.test(t))
          .map((t) => (f.waits.includes(t) ? `${t}, waits` : t))
          .toSorted()
      );
    };
    await done(OWNER, "POST", "/issues", { title: "Seats" });
    expect(
      await done(OWNER, "PATCH", "/issues/1", { assignees: [MINE] }),
    ).toEqual([`${String(MINE)} assign`]);
    await done(MEMBER, "PATCH", "/issues/1", { assignees: [MINE, THEIRS] });
    const says = (
      who: number,
      body: string,
      mentions: readonly number[] = [],
    ) => done(who, "POST", "/issues/1/comments", { body, mentions });
    expect(await says(OWNER, "Not more than 3.")).toEqual([
      `${String(MINE)} answered_you`,
      `${String(THEIRS)} assign, waits`,
    ]);
    expect(await says(MEMBER, "Noted.")).toEqual([
      `${String(MINE)} assign, waits`,
      `${String(THEIRS)} answered_you`,
    ]);
    expect(await says(OWNER, "@theirs Is that so?", [THEIRS])).toEqual([
      `${String(MINE)} assign, waits`,
      `${String(THEIRS)} mention`,
    ]);
    expect(await says(OTHER, "Me too")).toEqual([
      `${String(MINE)} assign, waits`,
      `${String(THEIRS)} assign, waits`,
    ]);
    // Taking a comment back wakes nobody: the ones it left waiting go on waiting.
    const said = await call(stub, MEMBER, "POST", "/issues/1/comments", {
      body: "Never mind.",
    });
    const { commentId } = said.body as { readonly commentId: number };
    await drained(stub);
    expect(
      await done(
        MEMBER,
        "DELETE",
        `/issues/comments/${String(commentId)}`,
        undefined,
      ),
    ).toEqual([
      `${String(MINE)} assign, waits`,
      `${String(THEIRS)} assign, waits`,
    ]);
    // What it's asked to do changed: heard as before, whoever did it.
    expect(
      await done(MEMBER, "PATCH", "/issues/1", { state: "closed" }),
    ).toEqual([`${String(MINE)} assign`, `${String(THEIRS)} assign`]);
  });

  it("tells an agent that whoever it asked closed the issue without an answer, unless they've written there since (githost#1089)", async () => {
    const AGENT = AGENT_IDS + 7;
    const f = fakes(
      new Map([
        [AGENT, "write"],
        [MEMBER, "write"],
      ]),
    );
    const { stub } = await repo("public", f);
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...user(AGENT),
        kind: "agent",
        owner: OWNER,
        chain: [OWNER],
        grantVersion: 0,
      },
    });
    let n = 0;
    /** An issue the agent asks its owner on. */
    const asked = async (): Promise<string> => {
      const opened = await call(stub, MEMBER, "POST", "/issues", {
        title: "Reserve seats",
      });
      expect(opened.status).toBe(201);
      const path = `/issues/${String(++n)}`;
      const ask = await stub.fetch(`https://repo${path}/comments`, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          body: "@owner Shall I go ahead?",
          mentions: [OWNER],
          asks: true,
        }),
      });
      expect(ask.status).toBe(201);
      await drained(stub);
      f.told.length = 0;
      return path;
    };
    /** What the agent is told by `act`. */
    const hears = async (
      act: () => Promise<{ readonly status: number }>,
    ): Promise<string[]> => {
      expect((await act()).status).toBeLessThan(300);
      await drained(stub);
      const mine = f.told.filter((t) => t.startsWith(`${String(AGENT)} `));
      f.told.length = 0;
      return mine.map((t) => t.slice(String(AGENT).length + 1));
    };
    const close = (who: number, path: string) => () =>
      call(stub, who, "PATCH", path, { state: "closed" });
    const one = await asked();
    expect(await hears(close(OWNER, one))).toEqual(["closed_without_answer"]);
    // They wrote first, as the page's box does with words in it: the comment is the answer.
    const two = await asked();
    expect(
      await hears(() =>
        call(stub, OWNER, "POST", `${two}/comments`, { body: "Yes" }),
      ),
    ).toEqual(["answered_you"]);
    expect(await hears(close(OWNER, two))).toEqual(["answered_you"]);
    // Asked again after that, a closing is no answer again.
    const three = await asked();
    await hears(() =>
      call(stub, OWNER, "POST", `${three}/comments`, { body: "Let me check" }),
    );
    await stub.fetch(`https://repo${three}/comments`, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + seal,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        body: "@owner So, shall I?",
        mentions: [OWNER],
        asks: true,
      }),
    });
    await drained(stub);
    f.told.length = 0;
    expect(await hears(close(OWNER, three))).toEqual(["closed_without_answer"]);
    // Whoever it didn't ask says nothing about its question by closing.
    const four = await asked();
    expect(await hears(close(MEMBER, four))).not.toContain(
      "closed_without_answer",
    );
  });

  it("tells everyone on a big team, the write's own call the first page and the rest from the queue", async () => {
    const big = Array.from({ length: 250 }, (_, i) => 5000 + i);
    // Some are on both teams, and one is mentioned by name too: each is told once.
    const f = fakes(
      new Map(),
      new Map([
        ["big", big],
        ["core", [OTHER, ...big.slice(90, 110)]],
      ]),
    );
    const { stub } = await repo("public", f);
    const named = big[200] ?? 0;
    const opened = await call(stub, OWNER, "POST", "/issues", {
      title: "Ask everyone",
      mentions: [named],
      mentionedTeams: ["big", "core"],
    });
    expect(opened.status).toBe(201);
    expect(f.calls.filter((c) => c.startsWith("expandTeams"))).toEqual([
      "expandTeams big,core",
    ]);
    for (let i = 0; i < 60 && f.told.length < 252; i++)
      await runDurableObjectAlarm(stub);
    expect(f.calls.filter((c) => c.startsWith("expandTeams"))).toEqual([
      "expandTeams big,core",
      "expandTeams big,core after 5098",
      "expandTeams big,core after 5198",
    ]);
    expect([...f.told].sort()).toEqual(
      [
        `${String(OWNER)} look`,
        `${String(named)} mention`,
        ...[OTHER, ...big.filter((id) => id !== named)].map(
          (id) => `${String(id)} team_mention`,
        ),
      ].sort(),
    );
  });

  it("goes ahead when a team can't be expanded, and tells it once it can; asks nothing in an agent's repository", async () => {
    const f = fakes(new Map([[OWNER, "admin"]]), new Map([["core", [OTHER]]]));
    const { stub } = await repo("public", f);
    f.failing.teams = true;
    const down = await call(stub, OWNER, "POST", "/issues", {
      title: "Ask @acme/core",
      mentionedTeams: ["core"],
    });
    expect(down.status).toBe(201);
    /** Run the queue now, whatever is scheduled later included. */
    const drain = () =>
      runInDurableObject(stub, async (instance: RepoDomain, state) => {
        state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
        await instance.alarm();
      });
    await drain();
    expect(f.told.filter((t) => t.endsWith("team_mention"))).toEqual([]);
    f.failing.teams = false;
    for (let i = 0; i < 3; i++) await drain();
    expect(f.told.filter((t) => t.endsWith("team_mention"))).toEqual([
      `${String(OTHER)} team_mention`,
    ]);

    f.calls.length = 0;
    const agents = await repo("public", f, AGENT_OWNED);
    const opened = await call(agents.stub, OWNER, "POST", "/issues", {
      title: "Ask @bot/core",
      mentionedTeams: ["core"],
    });
    expect(opened.status).toBe(201);
    await drained(agents.stub);
    expect(f.calls.filter((c) => c.startsWith("expandTeams"))).toEqual([]);
  });
});

describe("pulls over HTTP", () => {
  it("assigns only whom the Tenant says may be assigned, and asks to review only those given a role here", async () => {
    const f = fakes(
      new Map([[MEMBER, "write"]]),
      new Map(),
      new Map(),
      new Set([OTHER]),
    );
    const { stub, repoId } = await repo("public", f);
    const refusal = "cannot be assigned in this repository";
    const opened = await call(stub, OWNER, "POST", "/issues", {
      title: "Wrap",
      assignees: [OTHER],
    });
    expect(opened.status).toBe(422);
    expect(JSON.stringify(opened.body)).toContain(
      "assignees: account 22 " + refusal,
    );
    const issue = await call(stub, OWNER, "POST", "/issues", {
      title: "Wrap",
      assignees: [MEMBER],
    });
    expect(issue.status).toBe(201);
    const n = String((issue.body as { number: number }).number);
    expect(
      (await call(stub, OWNER, "PATCH", "/issues/" + n, { assignees: [OTHER] }))
        .status,
    ).toBe(422);
    expect(
      (
        await call(stub, OWNER, "POST", "/issues/" + n + "/assignees", {
          assignees: [MEMBER, OTHER],
        })
      ).status,
    ).toBe(422);
    // Taking someone off asks nothing.
    const asked = f.calls.filter((c) => c.startsWith("assignable")).length;
    expect(
      (
        await call(stub, OWNER, "DELETE", "/issues/" + n + "/assignees", {
          assignees: [OTHER],
        })
      ).status,
    ).toBe(200);
    expect(f.calls.filter((c) => c.startsWith("assignable")).length).toBe(
      asked,
    );
    const pull = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const reviewers =
      "/pulls/" +
      String((pull.body as Pulls.Stored).issue.number) +
      "/requested_reviewers";
    const refused = await call(stub, OWNER, "POST", reviewers, {
      reviewers: [OTHER],
    });
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.body)).toContain(
      "reviewers: account 22 isn't a person or agent with access to this repository",
    );
    // Asked by role, read included, and never by a public repository's openness.
    expect(f.calls.at(-1)).toBe("granted people 22");
    expect(
      (await call(stub, OWNER, "POST", reviewers, { reviewers: [MEMBER] }))
        .status,
    ).toBe(200);
  });

  it("opens no pull request from a public repository's saved work, nor into it, for who can't write there (githost#776)", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]));
    const { stub, repoId } = await repo("public", f);
    const saved = "ended/helper/20261221T000000Z";
    await runInDurableObject(stub, (_i: RepoDomain, state) => {
      for (const [name, oid] of [
        ["main", A],
        [saved, B],
      ])
        state.storage.sql.exec(
          "INSERT INTO refs (name, oid) VALUES (?, ?)",
          "refs/heads/" + String(name),
          oid,
        );
    });
    const open = async (
      who: number,
      head: string,
      base: string,
    ): Promise<{ status: number; body: unknown }> =>
      call(stub, who, "POST", "/pulls", {
        title: "What it left",
        head: { ref: head, repoId },
        base: { ref: base, repoId },
      });
    for (const [head, base] of [
      [saved, "main"],
      ["main", saved],
    ] as const) {
      const refused = await open(OTHER, head, base);
      expect(refused.status).toBe(422);
      expect(JSON.stringify(refused.body)).toContain(
        "branch " + saved + " doesn't exist",
      );
    }
    const opened = await open(MEMBER, saved, "main");
    expect(opened.status).toBe(201);
    // A stranger's own pull request isn't moved onto one either.
    await runInDurableObject(stub, (_i: RepoDomain, state) => {
      state.storage.sql.exec("UPDATE issues SET author_id = ?", OTHER);
    });
    expect(
      (
        await call(stub, OTHER, "PATCH", "/pulls/1", {
          base: { ref: saved, repoId },
        })
      ).status,
    ).toBe(422);
  });

  it("dismisses a review only inside the caller's ref scope on the pull's base, as main did", async () => {
    const f = fakes(
      new Map([
        [MEMBER, "write"],
        [OTHER, "write"],
      ]),
      new Map(),
      new Map([[MEMBER, ["refs/heads/agent/*"]]]),
    );
    const { stub, repoId } = await repo("public", f);
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const reviews =
      "/pulls/" +
      String((opened.body as Pulls.Stored).issue.number) +
      "/reviews";
    const given = await call(stub, OTHER, "POST", reviews, {
      event: "REQUEST_CHANGES",
      body: "Not yet.",
    });
    expect(given.status).toBe(201);
    const id = String((given.body as { reviewId: number }).reviewId);
    const dismiss = (who: number) =>
      call(stub, who, "PUT", reviews + "/" + id + "/dismissals", {
        message: "Addressed.",
      });
    const scoped = await dismiss(MEMBER);
    expect(scoped.status).toBe(403);
    expect(JSON.stringify(scoped.body)).toContain(
      "outside the refs you may push to",
    );
    expect((await dismiss(OWNER)).status).toBe(200);
  });

  it("holds a verdict to the reviewer's refs on the pull's base, as main did; a comment needs none", async () => {
    const f = fakes(
      new Map([[MEMBER, "write"]]),
      new Map(),
      new Map([[MEMBER, ["refs/heads/agent/*"]]]),
    );
    const { stub, repoId } = await repo("public", f);
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const reviews =
      "/pulls/" +
      String((opened.body as Pulls.Stored).issue.number) +
      "/reviews";
    const approve = await call(stub, MEMBER, "POST", reviews, {
      event: "APPROVE",
    });
    expect(approve.status).toBe(403);
    expect(JSON.stringify(approve.body)).toContain(
      "outside the refs you may push to",
    );
    const changes = await call(
      stub,
      MEMBER,
      "POST",
      reviews + "/pending/events",
      {
        event: "REQUEST_CHANGES",
        body: "No.",
      },
    );
    expect(changes.status).toBe(403);
    expect(
      (
        await call(stub, MEMBER, "POST", reviews, {
          event: "COMMENT",
          body: "Hm.",
        })
      ).status,
    ).toBe(201);
  });

  it("lets a reader approve and ask for changes, says those don't count, and refuses them a dismissal", async () => {
    const f = fakes(new Map([[MEMBER, "read"]]));
    const { stub, repoId } = await repo("private", f);
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const reviews =
      "/pulls/" +
      String((opened.body as Pulls.Stored).issue.number) +
      "/reviews";
    const statusOf = async (path: string, body: unknown) =>
      (await call(stub, MEMBER, "POST", path, body)).status;
    expect(await statusOf(reviews, { event: "COMMENT", body: "Hm." })).toBe(
      201,
    );
    const box = async (): Promise<unknown> => {
      const read = await call(
        stub,
        OWNER,
        "GET",
        reviews.replace("/reviews", "/merge"),
      );
      return (read.body as Merge.MergeBox).notCounted;
    };
    expect(await box()).toEqual([]);
    for (const given of [
      { event: "APPROVE" },
      { event: "REQUEST_CHANGES", body: "No." },
    ]) {
      const done = await call(stub, MEMBER, "POST", reviews, given);
      expect(done.status, JSON.stringify(done.body)).toBe(201);
      expect(await box()).toEqual([MEMBER]);
      const { reviewId } = done.body as Pulls.ReviewVal;
      expect(
        (
          await call(
            stub,
            MEMBER,
            "PUT",
            `${reviews}/${String(reviewId)}/dismissals`,
            { message: "Mine" },
          )
        ).status,
      ).toBe(403);
    }
  });

  it("pages reviews and threads newest first on ?order=desc, each once", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]));
    const { stub, repoId } = await repo("public", f);
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const pull = "/pulls/" + String((opened.body as Pulls.Stored).issue.number);
    for (const body of ["One", "Two", "Three"]) {
      const given = await call(stub, MEMBER, "POST", pull + "/reviews", {
        event: "COMMENT",
        body,
        comments: [{ path: "a.ts", line: 1, body: "On " + body }],
      });
      expect(given.status, JSON.stringify(given.body)).toBe(201);
    }
    const walk = async (
      list: string,
      order: string,
      said: (item: unknown) => unknown,
    ): Promise<unknown[]> => {
      const out: unknown[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 5; i++) {
        const page = await call(
          stub,
          OWNER,
          "GET",
          `${pull}/${list}?limit=2${order}${cursor === null ? "" : "&cursor=" + cursor}`,
        );
        expect(page.status).toBe(200);
        const p = page.body as { items: unknown[]; next: string | null };
        out.push(...p.items.map(said));
        cursor = p.next;
        if (cursor === null) break;
      }
      return out;
    };
    const words = (r: unknown) => (r as Pulls.ReviewVal).body;
    const lines = (t: unknown) =>
      (t as Pulls.ReviewThreadVal).comments[0]?.body;
    expect(await walk("reviews", "", words)).toEqual(["One", "Two", "Three"]);
    expect(await walk("reviews", "&order=desc", words)).toEqual([
      "Three",
      "Two",
      "One",
    ]);
    expect(await walk("threads", "", lines)).toEqual([
      "On One",
      "On Two",
      "On Three",
    ]);
    expect(await walk("threads", "&order=desc", lines)).toEqual([
      "On Three",
      "On Two",
      "On One",
    ]);
    expect(
      (await call(stub, OWNER, "GET", pull + "/reviews?order=newest")).status,
    ).toBe(400);
  });

  it("opens a pull, takes a member's approval, and reads the page and the commit's pulls", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]));
    const { stub, repoId } = await repo("public", f);
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    expect(opened.status).toBe(201);
    const number = (opened.body as Pulls.Stored).issue.number;
    const own = await call(
      stub,
      OWNER,
      "POST",
      "/pulls/" + String(number) + "/reviews",
      {
        event: "APPROVE",
      },
    );
    expect(own.status).toBe(422);
    // A draft comment, edited then removed by its id over HTTP.
    const drafted = await call(
      stub,
      MEMBER,
      "POST",
      "/pulls/" + String(number) + "/reviews",
      { comments: [{ path: "a.ts", line: 1, body: "Hmm." }] },
    );
    expect(drafted.status).toBe(201);
    const pending = await call(
      stub,
      MEMBER,
      "GET",
      "/pulls/" + String(number) + "/reviews/pending",
    );
    const draftId = (pending.body as Pulls.PendingReviewVal).comments[0]
      ?.commentId;
    const draftPath =
      "/pulls/" +
      String(number) +
      "/reviews/pending/comments/" +
      String(draftId);
    const edited = await call(stub, MEMBER, "PATCH", draftPath, {
      body: "Hmm, why?",
    });
    expect(edited.status).toBe(200);
    expect((edited.body as Pulls.PendingReviewVal).comments).toMatchObject([
      { commentId: draftId, body: "Hmm, why?" },
    ]);
    const removed = await call(stub, MEMBER, "DELETE", draftPath);
    expect((removed.body as Pulls.PendingReviewVal).comments).toEqual([]);
    expect((await call(stub, OWNER, "DELETE", draftPath)).status).toBe(404);
    await call(
      stub,
      MEMBER,
      "DELETE",
      "/pulls/" + String(number) + "/reviews/pending",
    );
    const approved = await call(
      stub,
      MEMBER,
      "POST",
      "/pulls/" + String(number) + "/reviews",
      { event: "APPROVE" },
    );
    expect(approved.status).toBe(201);
    const page = await call(
      stub,
      OWNER,
      "GET",
      "/pulls/" + String(number) + "/page",
    );
    expect(page.status).toBe(200);
    const read = page.body as Pulls.PageRead;
    expect(read.pull.reviewState).toBe("approved");
    expect(read.reviews).toHaveLength(1);
    expect(read.viewer.pull.approve.allowed).toBe(false);
    const commits = await call(stub, null, "GET", "/commits/" + B + "/pulls");
    expect(commits.status).toBe(200);
    expect(
      (commits.body as { items: Pulls.Stored[] }).items.map(
        (p) => p.issue.number,
      ),
    ).toEqual([number]);
    // The issue page of a pull reads through the pulls action, and the same window.
    expect(
      (await call(stub, null, "GET", "/issues/" + String(number) + "/page"))
        .status,
    ).toBe(200);
  });
});

describe("an API client's reads over HTTP", () => {
  it("reads an issue's last comments, oldest first, and refuses a last out of range", async () => {
    const f = fakes(new Map());
    const { stub } = await repo("public", f);
    await call(stub, OWNER, "POST", "/issues", { title: "Comments" });
    for (const body of ["one", "two", "three"])
      await call(stub, OWNER, "POST", "/issues/1/comments", { body });
    const res = await stub.fetch("https://repo/issues/1/comments?last=2");
    expect(res.status).toBe(200);
    const last = await res.json<Repo.Page<Issues.CommentVal>>();
    expect(last.items.map((c) => c.body)).toEqual(["two", "three"]);
    expect(last.next).toBeNull();
    for (const bad of ["0", "101", "x"])
      expect(
        (await call(stub, null, "GET", "/issues/1/comments?last=" + bad))
          .status,
      ).toBe(400);
  });

  it("reads a pull's view in one call: reviews, first and last comments, head checks and required contexts", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]));
    const { stub, repoId } = await repo("public", f);
    await runInDurableObject(stub, (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("no context");
      Rules.put(
        context.sql,
        "main",
        {
          ...Protection.MIGRATED,
          reviews: null,
          checks: { strict: false, contexts: ["build"], runner: [] },
        },
        OWNER,
        Date.now(),
      );
    });
    await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    for (const body of ["first", "second", "third"])
      await call(stub, OWNER, "POST", "/issues/1/comments", { body });
    await call(stub, MEMBER, "POST", "/pulls/1/reviews", { event: "APPROVE" });
    await call(stub, OWNER, "POST", "/ci/checks", {
      name: "build",
      headOid: B,
      conclusion: "success",
    });
    await call(stub, OWNER, "POST", "/ci/statuses/" + B, {
      state: "pending",
      context: "deploy",
    });
    const res = await stub.fetch("https://repo/pulls/1/view", {
      headers: await as(OWNER),
    });
    expect(res.status).toBe(200);
    const view = await res.json<Pulls.View>();
    expect(view.pull.issue.title).toBe("Wrap the header");
    expect(view.pull.queueRequired).toBe(false);
    expect(view.reviews.items.map((r) => r.state)).toEqual(["APPROVED"]);
    expect(view.comments.items.map((c) => c.body)).toEqual([
      "first",
      "second",
      "third",
    ]);
    expect(view.commentsLast.map((c) => c.body)).toEqual([
      "first",
      "second",
      "third",
    ]);
    expect(view.required).toEqual(["build"]);
    expect(view.rollup).toMatchObject({
      oid: B,
      checkRunsTotal: 1,
      statusesTotal: 1,
      next: null,
    });
    // A page of contexts from a cursor: past the check run, the status.
    const paged = await (
      await stub.fetch("https://repo/pulls/1/view?checks_cursor=c:build")
    ).json<Pulls.View>();
    expect(paged.rollup?.checks).toEqual([]);
    expect(paged.rollup?.statuses.map((s) => s.context)).toEqual(["deploy"]);
    expect(
      (await call(stub, null, "GET", "/pulls/1/view?checks_cursor=x")).status,
    ).toBe(400);
    // A token that reads pull requests but not checks: the rollup while anyone may see it, not once
    // the repository is private.
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...user(OWNER),
        token: {
          id: "t1",
          scopes: { pull_requests: "read" },
          repos: "all",
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
      },
    });
    const scoped = async (): Promise<Pulls.View> => {
      const res = await stub.fetch("https://repo/pulls/1/view", {
        headers: { Authorization: "Bearer " + seal },
      });
      expect(res.status).toBe(200);
      return await res.json<Pulls.View>();
    };
    expect((await scoped()).rollup).not.toBeNull();
    expect((await call(stub, null, "GET", "/pulls/9/view")).status).toBe(404);
    expect(
      (await call(stub, OWNER, "PATCH", "/", { visibility: "private" })).status,
    ).toBe(200);
    expect((await scoped()).rollup).toBeNull();
  });
});

describe("assigning an agent over HTTP", () => {
  it("starts it only for a credential that could start it by hand: never a person's fine-grained token, however wide", async () => {
    const { stub } = await repo("private", fakes());
    const agent = AGENT_IDS + 7;
    const starts = (): Promise<number> =>
      runInDurableObject(
        stub,
        (_instance: RepoDomain, state) =>
          state.storage.sql
            .exec<{ n: number }>(
              "SELECT count(*) AS n FROM actor_queue WHERE type = 'issues/assign-start'",
            )
            .one().n,
      );
    const opened = async (): Promise<string> => {
      const made = await call(stub, OWNER, "POST", "/issues", {
        title: "Do it",
      });
      expect(made.status).toBe(201);
      return String((made.body as { number: number }).number);
    };
    // The owner's own token, scoped to write contents and issues: it may assign, and starts nothing.
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...user(OWNER),
        credential: { kind: "token", id: "t1", expiresAt: null },
        token: {
          id: "t1",
          scopes: { contents: "write", issues: "write" },
          repos: "all",
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
      },
    });
    const byToken = await stub.fetch(
      "https://repo/issues/" + (await opened()),
      {
        method: "PATCH",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ assignees: [agent] }),
      },
    );
    expect(byToken.status).toBe(200);
    expect(await starts()).toBe(0);
    // Signed in, the same person's assignment starts it.
    expect(
      (
        await call(stub, OWNER, "PATCH", "/issues/" + (await opened()), {
          assignees: [agent],
        })
      ).status,
    ).toBe(200);
    expect(await starts()).toBe(1);
  });
});

describe("an agent's start puts its 👀 on the issue", () => {
  it("as the agent auth acts for, where that agent may react itself; nobody else can ask", async () => {
    const AGENT = AGENT_IDS + 7;
    const OUTSIDE = AGENT_IDS + 8;
    const { stub } = await repo(
      "private",
      fakes(
        new Map([
          [AGENT, "write"],
          [OUTSIDE, null],
        ]),
      ),
    );
    const made = await call(stub, OWNER, "POST", "/issues", { title: "Do it" });
    expect(made.status).toBe(201);
    const path = "/issues/" + String((made.body as { number: number }).number);
    const pickedUp = async (agent: number): Promise<number> =>
      (
        await stub.fetch("https://repo" + path + "/picked-up", {
          method: "POST",
          headers: {
            Authorization:
              "Bearer " +
              (await testSeal({
                iss: "auth",
                key: TEST_KEYS.authPrivate,
                sub: { kind: "service", purpose: "session", for: agent },
              })),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ ownerId: OWNER }),
        })
      ).status;
    expect(await pickedUp(AGENT)).toBe(204);
    expect(await pickedUp(OUTSIDE)).toBe(404);
    expect(
      (await call(stub, OWNER, "POST", path + "/picked-up", { ownerId: OWNER }))
        .status,
    ).toBeGreaterThanOrEqual(401);
    const { body } = await call(stub, OWNER, "GET", path + "/reactions");
    expect((body as { items: unknown[] }).items).toMatchObject([
      { content: "eyes", account: AGENT },
    ]);
  });
});

describe("an assignment that waited for somewhere to run", () => {
  it("still stands while the issue is open and the agent's, as auth asks for that agent alone", async () => {
    const AGENT = AGENT_IDS + 7;
    const { stub } = await repo("private", fakes(new Map([[AGENT, "write"]])));
    const made = await call(stub, OWNER, "POST", "/issues", {
      title: "Do it",
      assignees: [AGENT],
    });
    expect(made.status).toBe(201);
    const path = "/issues/" + String((made.body as { number: number }).number);
    const stands = async (agent: number, at = path): Promise<unknown> => {
      const res = await stub.fetch("https://repo" + at + "/still-assigned", {
        headers: {
          Authorization:
            "Bearer " +
            (await testSeal({
              iss: "auth",
              key: TEST_KEYS.authPrivate,
              sub: { kind: "service", purpose: "session", for: agent },
            })),
        },
      });
      return res.status === 200 ? await res.json() : res.status;
    };
    const open = { open: true, closedAt: null };
    expect(await stands(AGENT)).toEqual({ stands: true, ...open });
    // Another's to do, and still to be done.
    expect(await stands(AGENT + 1)).toEqual({ stands: false, ...open });
    expect(await stands(AGENT, "/issues/9999")).toEqual({
      stands: false,
      open: false,
      closedAt: null,
    });
    expect(
      (await call(stub, OWNER, "GET", path + "/still-assigned")).status,
    ).toBeGreaterThanOrEqual(401);
    await call(stub, OWNER, "PATCH", path, { state: "closed" });
    expect(await stands(AGENT)).toEqual({
      stands: false,
      open: false,
      closedAt: expect.any(Number) as unknown,
    });
    await call(stub, OWNER, "PATCH", path, { state: "open", assignees: [] });
    expect(await stands(AGENT)).toEqual({ stands: false, ...open });
  });
});

describe("a program's start, for the person who pressed it", () => {
  const starts =
    (stub: DurableObjectStub<RepoDomain>) =>
    async (
      person: number,
      path: string,
      body: unknown,
      purpose = "program",
      method: "POST" | "GET" = "POST",
    ): Promise<{ status: number; body: unknown }> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { kind: "service", purpose, for: person },
      });
      const res = await stub.fetch("https://repo" + path, {
        method,
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: await res.json() };
    };

  it("opens their issue once, however often its answer is lost, as they'd open it themselves", async () => {
    const { stub } = await repo("private", fakes(new Map([[OTHER, null]])));
    const start = starts(stub);
    // The same words by hand, before the start.
    const words = { title: "A bird guide", body: "A bird guide, please." };
    expect((await call(stub, OWNER, "POST", "/issues", words)).status).toBe(
      201,
    );
    await new Promise((r) => setTimeout(r, 5));
    const since = Date.now();
    const first = await start(OWNER, "/issues", { ...words, since });
    expect(first).toMatchObject({
      status: 201,
      body: { number: 2, author: { accountId: OWNER } },
    });
    expect(await start(OWNER, "/issues", { ...words, since })).toMatchObject({
      status: 201,
      body: { number: 2 },
    });
    // Other words are another issue.
    expect(
      await start(OWNER, "/issues", { ...words, body: "And bats.", since }),
    ).toMatchObject({ status: 201, body: { number: 3 } });
    // It says when it first asked, always.
    expect((await start(OWNER, "/issues", words)).status).toBe(422);
  });

  it("gives its lead the issue as the person's own act, and starts nobody by it (githost#1106)", async () => {
    const LEAD = AGENT_IDS + 7;
    const { stub } = await repo(
      "private",
      fakes(
        new Map([
          [LEAD, "write"],
          [OTHER, null],
        ]),
      ),
    );
    const start = starts(stub);
    const words = { title: "A bird guide", body: "A bird guide, please." };
    await start(OWNER, "/issues", { ...words, since: Date.now() });
    const path = "/issues/1/assignees";
    const assignees = { assignees: [LEAD] };
    expect((await start(OTHER, path, assignees)).status).toBe(404);
    expect(
      (await start(OWNER, path, assignees, "session")).status,
    ).toBeGreaterThanOrEqual(401);
    // Its answer lost, it's asked again: one assignment.
    for (let i = 0; i < 2; i++)
      expect(await start(OWNER, path, assignees)).toMatchObject({
        status: 200,
        body: { assignees: [LEAD] },
      });
    const kept = await runInDurableObject(stub, (_instance, state) => ({
      by: state.storage.sql
        .exec(
          "SELECT a.account_id AS accountId FROM issue_assignees i JOIN acts a ON a.id = i.act WHERE i.number = 1",
        )
        .toArray(),
      starts: state.storage.sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM actor_queue WHERE type = 'issues/assign-start'",
        )
        .one().n,
    }));
    expect(kept).toEqual({ by: [{ accountId: OWNER }], starts: 0 });
  });

  it("does nothing for somebody who couldn't by hand, or on another claim", async () => {
    const { stub } = await repo("private", fakes(new Map([[OTHER, null]])));
    const start = starts(stub);
    const issue = { title: "Mine", body: "", since: 1 };
    const files = { edits: [{ path: "AGENTS.md", content: "x", base: null }] };
    for (const [path, body] of [
      ["/issues", issue],
      ["/commits", files],
    ] as const) {
      expect((await start(OTHER, path, body)).status, path).toBe(404);
      // An agent never presses, and auth's other claims don't open these.
      expect((await start(AGENT_IDS + 7, path, body)).status, path).toBe(403);
      expect(
        (await start(OWNER, path, body, "session")).status,
        path,
      ).toBeGreaterThanOrEqual(401);
    }
    const { body } = await call(stub, OWNER, "GET", "/issues");
    expect((body as { items: unknown[] }).items).toEqual([]);
  });

  it("opens one pull request from the start's branch however often it's asked, and says how it stands (program#493)", async () => {
    const { stub } = await repo("private", fakes(new Map([[OTHER, null]])));
    const start = starts(stub);
    const branch = "githost/start-" + "0123456789abcdef".repeat(2);
    // The start's branch as an earlier try left it, its answer lost: nothing is committed again.
    await runInDurableObject(stub, (_instance, state) => {
      for (const [name, oid] of [
        ["refs/heads/main", A],
        ["refs/heads/" + branch, B],
      ] as const)
        state.storage.sql.exec(
          "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, NULL)",
          name,
          oid,
        );
    });
    const asked = {
      branch,
      title: "Start a program: A bird guide",
      body: "Why",
      message: "Start a program",
      edits: [{ path: "AGENTS.md", content: "x", base: null }],
    };
    for (let i = 0; i < 2; i++)
      expect(await start(OWNER, "/starts/pull", asked)).toEqual({
        status: 201,
        body: { number: 1 },
      });
    const stands = (person: number, purpose = "program") =>
      start(person, "/starts/pull/1?role=program-lead", null, purpose, "GET");
    expect(await stands(OWNER)).toEqual({
      status: 200,
      body: { state: "open" },
    });
    // Nobody who couldn't by hand, nor on another claim, nor onto a branch that isn't a start's own.
    expect((await stands(OTHER)).status).toBe(404);
    expect((await start(OTHER, "/starts/pull", asked)).status).toBe(404);
    expect((await stands(OWNER, "session")).status).toBeGreaterThanOrEqual(401);
    expect(
      (await start(OWNER, "/starts/pull", { ...asked, branch: "main" })).status,
    ).toBe(422);
    expect(
      (await call(stub, OWNER, "PATCH", "/pulls/1", { state: "closed" }))
        .status,
    ).toBe(200);
    expect(await stands(OWNER)).toMatchObject({
      status: 200,
      body: { state: "closed" },
    });
    // Closed, it's still the start's: asked again, no second one is opened over its person's head.
    expect((await start(OWNER, "/starts/pull", asked)).body).toEqual({
      number: 1,
    });
  });
});

/** OWNER's seal through a token that has only `scopes`. */
const narrowed = (
  scopes: Readonly<Record<string, "read" | "write">>,
): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      ...user(OWNER),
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

describe("references over HTTP", () => {
  it("keeps what a mention's source says from a token that doesn't read its kind, on every read of the timeline", async () => {
    const { stub, repoId } = await repo("private", fakes(new Map()));
    const made = async (path: string, body: unknown) => {
      expect((await call(stub, OWNER, "POST", path, body)).status).toBe(201);
    };
    await made("/issues", { title: "It breaks" });
    await made("/pulls", {
      title: "The secret fix",
      body: "Fixes #1",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    await made("/issues", { title: "The secret plan", body: "After #2" });
    const read = async (
      scopes: Readonly<Record<string, "read" | "write">>,
      path: string,
    ): Promise<string> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...user(OWNER),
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
      const res = await stub.fetch("https://repo" + path, {
        headers: { Authorization: "Bearer " + seal },
      });
      expect(res.status, path).toBe(200);
      return await res.text();
    };
    const issues = { issues: "read" } as const;
    const pulls = { pull_requests: "read" } as const;
    const cases = [
      ["/issues/1/timeline", issues, "The secret fix", 2],
      ["/issues/1/events", issues, "The secret fix", 2],
      ["/issues/1/page", issues, "The secret fix", 2],
      ["/issues/2/timeline", pulls, "The secret plan", 3],
      ["/issues/2/events", pulls, "The secret plan", 3],
      ["/pulls/2/page", pulls, "The secret plan", 3],
    ] as const;
    for (const [path, narrow, title, number] of cases) {
      const said = await read(narrow, path);
      expect(said, path).not.toContain(title);
      // That something mentioned it, and which number, stays.
      expect(said, path).toContain(`"number":${String(number)},"title":null`);
      expect(await read({ ...issues, ...pulls }, path), path).toContain(title);
    }
    // What a pull request was asked for is an issue's words (githost#1095).
    const asked = "/pulls/2/page?asked_as=ines/app";
    // The page's own `asked`: `viewer.hears` has one too, of the agents waiting for the reader's answer.
    const narrowed = await read(pulls, asked);
    expect(JSON.parse(narrowed)).not.toHaveProperty("asked");
    expect(narrowed).not.toContain("It breaks");
    const whole = await read({ ...issues, ...pulls }, asked);
    expect(JSON.parse(whole)).toHaveProperty("asked");
    expect(whole).toContain("It breaks");
    // What closes what: each kind only for a token that reads it.
    for (const [path, narrow, title] of [
      ["/issues/2/closing?as=ines/app", pulls, "It breaks"],
      ["/issues/1/closing?as=ines/app", issues, "The secret fix"],
    ] as const) {
      expect(await read(narrow, path), path).not.toContain(title);
      expect(await read({ ...issues, ...pulls }, path), path).toContain(title);
    }
    // Public, it's what a visitor with no token reads.
    expect(
      (await call(stub, OWNER, "PATCH", "/", { visibility: "public" })).status,
    ).toBe(200);
    for (const [path, narrow, title] of cases)
      expect(await read(narrow, path), path).toContain(title);
  });

  it("lets a token write to a comment, by its id, as it may to what the comment is on, and `issues` to a pull request's too", async () => {
    const { stub, repoId } = await repo("private", fakes(new Map()));
    const id = async (path: string, body: unknown): Promise<number> => {
      const { status, body: made } = await call(
        stub,
        OWNER,
        "POST",
        path,
        body,
      );
      expect(status).toBe(201);
      return (made as { readonly commentId: number }).commentId;
    };
    await call(stub, OWNER, "POST", "/issues", { title: "It breaks" });
    await call(stub, OWNER, "POST", "/pulls", {
      title: "Mend it",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const as = async (
      scopes: Readonly<Record<string, "read" | "write">>,
      method: string,
      path: string,
      body?: unknown,
    ): Promise<number> => {
      const res = await stub.fetch("https://repo" + path, {
        method,
        headers: {
          Authorization: "Bearer " + (await narrowed(scopes)),
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      await res.arrayBuffer();
      return res.status;
    };
    const kinds = [
      [1, { issues: "write" }, { pull_requests: "write" }],
      [2, { pull_requests: "write" }, { issues: "write" }],
    ] as const;
    const out: string[] = [];
    for (const [number, own, other] of kinds)
      for (const [scopes, may] of [
        [other, false],
        [own, true],
      ] as const) {
        const on = await id(`/issues/${String(number)}/comments`, {
          body: "Said",
        });
        const at = "/issues/comments/" + String(on);
        const thing = `comment/${String(on)}`;
        await call(stub, OWNER, "PATCH", at, { body: "Said again" });
        const issue = "/issues/" + String(number);
        const writes = [
          ["PATCH", at, { body: "Mine now" }],
          ["PUT", at + "/pin"],
          ["DELETE", at + "/pin"],
          ["POST", at + "/reactions", { content: "+1" }],
          ["DELETE", at + "/reactions/+1"],
          ["POST", issue + "/reactions", { content: "+1" }],
          ["DELETE", issue + "/reactions/+1"],
          ["POST", "/issues/versions/restore", { thingId: thing, version: 1 }],
          ["POST", "/issues/versions/delete", { thingId: thing, version: 1 }],
          ["DELETE", at],
        ] as const;
        // `issues` writes to a pull request's conversation too, as on GitHub (githost#1105), but for what
        // answers somebody else's words there.
        const either = (path: string) =>
          number === 2 && !path.endsWith("/pin") && !path.includes("/versions");
        for (const [method, path, body] of writes) {
          const status = await as(scopes, method, path, body);
          if (status < 300 !== (may || either(path)))
            out.push(
              `${Object.keys(scopes)[0] ?? ""} on #${String(number)}: ${method} ${path} ${String(status)}`,
            );
        }
      }
    expect(out).toEqual([]);
  });

  it("lets `issues` alone comment on, label and lock a pull request, and tells it nothing of one it can't read", async () => {
    const { stub, repoId } = await repo("private", fakes(new Map()));
    const ask = async (
      scopes: Readonly<Record<string, "read" | "write">>,
      method: string,
      path: string,
      body?: unknown,
    ) => {
      const res = await stub.fetch("https://repo" + path, {
        method,
        headers: {
          Authorization: "Bearer " + (await narrowed(scopes)),
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      return { status: res.status, text };
    };
    for (const [path, body] of [
      ["/issues", { title: "It breaks" }],
      [
        "/pulls",
        {
          title: "Quiet mend",
          body: "Quiet words",
          head: { ref: "wrap", oid: B, repoId },
          base: { ref: "main", oid: A, repoId },
        },
      ],
      ["/issues/2/labels", { labels: ["quiet"] }],
      ["/issues/2/comments", { body: "Quiet doubts" }],
    ] as const)
      expect(
        (await call(stub, OWNER, "POST", path, body)).status,
        path,
      ).toBeLessThan(300);
    const issues = { issues: "write" } as const;
    const pulls = { pull_requests: "write" } as const;
    const LABELS = "/issues/2/labels";

    const labeled = [
      await ask(issues, "POST", LABELS, { labels: ["Ready"] }),
      await ask(issues, "DELETE", LABELS + "/ready"),
    ];
    expect(labeled.map((r) => r.status)).toEqual([200, 200]);
    // Only the label it named, and none of the pull request.
    expect(labeled.map((r): unknown => JSON.parse(r.text))).toMatchObject([
      { labels: [{ name: "Ready" }] },
      { labels: [] },
    ]);
    const said = await ask(issues, "POST", "/issues/2/comments", {
      body: "Checked",
    });
    expect(said.status).toBe(201);
    // Somebody else's comment, which it may change and never read.
    const edited = await ask(issues, "PATCH", "/issues/comments/1", {
      body: "Withdrawn",
    });
    expect(edited.status, edited.text).toBe(200);
    expect((await ask(issues, "PUT", "/issues/2/lock", {})).status).toBe(204);
    expect((await ask(issues, "DELETE", "/issues/2/lock")).status).toBe(204);
    for (const { text } of [...labeled, said, edited])
      expect(text.toLowerCase()).not.toContain("quiet");
    // Whoever reads it is answered with it.
    expect(
      JSON.parse(
        (await ask(pulls, "POST", LABELS, { labels: ["Ready"] })).text,
      ),
    ).toMatchObject({
      labels: [{ name: "quiet" }, { name: "Ready" }],
      number: 2,
      title: "Quiet mend",
    });

    // What answers with the pull request, or is the pull request, takes `pull_requests`.
    for (const [method, path, body] of [
      ["GET", "/issues/2"],
      ["GET", "/issues/2/timeline"],
      ["PATCH", "/issues/2", { title: "Mine" }],
      ["PATCH", "/issues/2", { state: "closed" }],
      ["POST", "/issues/2/assignees", { assignees: [OWNER] }],
    ] as const) {
      const r = await ask(issues, method, path, body);
      expect([method, path, r.status]).toEqual([method, path, 403]);
      expect(r.text.toLowerCase()).not.toContain("quiet");
    }
    // `pull_requests` alone does nothing to an issue, and reading writes nothing.
    for (const [scopes, path, body] of [
      [pulls, "/issues/1/comments", { body: "x" }],
      [pulls, "/issues/1/labels", { labels: ["x"] }],
      [{ issues: "read" }, "/issues/2/comments", { body: "x" }],
      [{ issues: "read" }, LABELS, { labels: ["x"] }],
      [{ contents: "write" }, "/issues/2/comments", { body: "x" }],
    ] as const)
      expect([
        Object.keys(scopes),
        path,
        (await ask(scopes, "POST", path, body)).status,
      ]).toEqual([Object.keys(scopes), path, 403]);
  });

  it("gives the repository's labels and milestones to a token for issues or for pull requests (githost#1102)", async () => {
    const { stub } = await repo("private", fakes(new Map()));
    const status = async (
      scopes: Readonly<Record<string, "read" | "write">>,
      method: string,
      path: string,
      body?: unknown,
    ): Promise<number> => {
      const res = await stub.fetch("https://repo" + path, {
        method,
        headers: {
          Authorization: "Bearer " + (await narrowed(scopes)),
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      await res.arrayBuffer();
      return res.status;
    };
    for (const [path, body] of [
      ["/labels/kept", { color: "ff0000" }],
      ["/milestones", { title: "Kept" }],
    ] as const)
      expect(
        (
          await call(
            stub,
            OWNER,
            path === "/milestones" ? "POST" : "PUT",
            path,
            body,
          )
        ).status,
        path,
      ).toBeLessThan(300);
    const reads = [
      "/labels",
      "/labels?q=k",
      "/labels/kept",
      "/milestones",
      "/milestones/1",
    ];
    const writes = [
      ["PUT", "/labels/made", { color: "00ff00" }],
      ["DELETE", "/labels/made"],
      ["POST", "/milestones", { title: "Made" }],
      ["PATCH", "/milestones/2", { title: "Made again" }],
      ["DELETE", "/milestones/2"],
    ] as const;
    // One repository for them all, so a later round's milestone has a later number.
    let milestone = 2;
    const out: string[] = [];
    for (const [scopes, mayRead, mayWrite] of [
      [{ issues: "write" }, true, true],
      [{ pull_requests: "write" }, true, true],
      [{ issues: "read" }, true, false],
      [{ pull_requests: "read" }, true, false],
      [{ contents: "write" }, false, false],
    ] as const) {
      for (const path of reads) {
        const s = await status(scopes, "GET", path);
        if (s !== (mayRead ? 200 : 403))
          out.push(`${JSON.stringify(scopes)} GET ${path} ${String(s)}`);
      }
      for (const [method, at, body] of writes) {
        const path = at.replace("/2", "/" + String(milestone));
        const s = await status(scopes, method, path, body);
        if (mayWrite ? s >= 300 : s !== 403)
          out.push(`${JSON.stringify(scopes)} ${method} ${path} ${String(s)}`);
      }
      if (mayWrite) milestone++;
    }
    expect(out).toEqual([]);
  });

  // Every GET a person's token may ask of a repository, with each query of ASKED. A new read is tried by
  // itself. It fails here until it's told how to ask one that needs a query, what a new parameter of a path
  // names, and whether a new option can change which kind is answered.
  it("answers a token without issues, or without pull requests, nothing of that kind, on any read", async () => {
    const { stub, repoId } = await repo("private", fakes(new Map()));
    const send = async (method: string, path: string, body: unknown) => {
      const done = await call(stub, OWNER, method, path, body);
      expect(done.status, path).toBeLessThan(300);
    };
    await send("POST", "/issues", { title: "issueword", body: "issueword" });
    await send("POST", "/pulls", {
      title: "pullword",
      body: "pullword, fixes #1",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    for (const [n, word] of [
      ["1", "issueword"],
      ["2", "pullword"],
    ] as const) {
      // Each names the other kind, and each text has an earlier version.
      const beside = `beside #${n === "1" ? "2" : "1"}`;
      await send("POST", `/issues/${n}/comments`, {
        body: `${word} ${beside}`,
      });
      await send("PATCH", "/issues/comments/" + n, { body: `${word}, mended` });
      await send("PATCH", "/issues/" + n, {
        title: word + " x",
        body: n === "1" ? word : word + " still fixes #1",
      });
      await send("POST", `/issues/${n}/reactions`, { content: "heart" });
    }
    await send("POST", "/pulls/2/reviews", {
      event: "COMMENT",
      body: "pullword",
    });
    // A Project for each, whose id stands for the kind of its item, as the words do.
    const PROJECTS = { issues: 770_001, pulls: 770_002 };
    await runInDurableObject(stub, (_i, state: DurableObjectState) => {
      for (const [number, project] of [
        [1, PROJECTS.issues],
        [2, PROJECTS.pulls],
      ] as const)
        state.storage.sql.exec(
          "INSERT INTO project_items (number, project_id, item_id, joined_at) VALUES (?, ?, 1, 1)",
          number,
          project,
        );
    });

    // What an agent said of each. Older than a day: the Agents page has a test of its own.
    await runInDurableObject(stub, (_i, state: DurableObjectState) => {
      for (const [id, number, word] of [
        [1, 2, "pullword"],
        [2, 1, "issueword"],
      ] as const)
        state.storage.sql.exec(
          "INSERT INTO said (home_id, status_id, agent_id, at, text, issue_number, names, visibility) VALUES (1, ?, 9, ?, ?, ?, '[]', 'private')",
          id,
          id,
          `${word} on #${String(number)}`,
          number,
        );
    });

    /** What the reads that need a query, or whose options can change which kind is answered, are asked. */
    const ASKED: Readonly<Record<string, readonly string[]>> = {
      "/issues": [
        "",
        "?pulls=true",
        "?pulls=true&state=all",
        "?numbers=1,2",
        "?numbers=1,2&pulls=true",
      ],
      "/issues/asked": ["?text=Fixes+%231&as=acme/web"],
      "/issues/similar": ["?title=issueword+pullword+x"],
      "/issues/comments": ["", "?sort=updated&direction=desc", "?since=1"],
      "/issues/link-facts": ["?numbers=1,2"],
      "/issues/texts": ["?numbers=1,2"],
      "/issues/reactors": ["?issues=1,2&comments=1,2&most=5"],
      "/issues/versions": [
        "?thing=issue/1/title",
        "?thing=issue/1/body",
        "?thing=comment/1",
        "?thing=issue/2/title",
        "?thing=issue/2/body",
        "?thing=comment/2",
      ],
      "/project-items/projects": ["?numbers=1,2"],
      "/statuses": ["", "?number=1", "?number=2"],
      "/statuses/issues": [
        "?number=1&number=2",
        "?number=1&number=2&since=1&leftSince=1",
        "?number=1&number=2&closing=1",
      ],
      "/pulls": ["", "?numbers=1,2", "?status=all"],
      "/overlaps": ["?ref=wrap", "?path=README.md"],
      "/merge-queue": ["?branch=main"],
      "/issues/:number(\\d+)/sub-issue-of": ["?repo_id=1&number=2"],
      "/ci/states": ["?oids=" + B],
      "/pulls/:number(\\d+)/page": ["", "?placed=1", "?asked_as=acme/web"],
    };
    /** What needs more than this repository holds: it has no words of either kind to give away. */
    const NEITHER: ReadonlySet<string> = new Set([
      "/starts/setup", // a commit's files
      "/lfs/files/:oid", // a file's bytes
      "/forks/upstream", // a fork's commits, and this isn't one
      "/wiki/pages", // a wiki's repository, and this isn't one
      "/wiki/search",
      "/pulls/versions", // a pull request's alone: pulls:read whatever it's asked
    ]);
    /** Options that page, order or narrow what's answered, and never add the other kind. */
    const NARROWS: ReadonlySet<string> = new Set(
      (
        "limit skip after before cursor since page per_page sort direction order state states status type q " +
        "assignee milestone labels author mentioned head_ref base refs content last first most by except " +
        "agentId newest review repo_id timeline_after timeline_from checks_cursor placed_at as"
      ).split(" "),
    );
    /** What a parameter of a path names, when it's no issue, pull request or comment on one. */
    const OTHERS: ReadonlySet<string> = new Set(
      (
        "id accountId homeId statusId reviewId threadId name oid file tag placeholder pattern secret variable attempt " +
        "releaseId assetId deploymentId watchId webhook_id delivery_id"
      ).split(" "),
    );

    const every = Object.fromEntries(
      TOKEN_PERMISSIONS.map((p) => [p, "read"] as const),
    );
    const without = (p: string) =>
      Object.fromEntries(Object.entries(every).filter(([k]) => k !== p));
    const both = await narrowed(every);
    const narrow = [
      {
        seal: await narrowed(without("pull_requests")),
        lacks: "pull requests",
        words: ["pullword", String(PROJECTS.pulls)],
        number: "2",
      },
      {
        seal: await narrowed(without("issues")),
        lacks: "issues",
        words: ["issueword", String(PROJECTS.issues)],
        number: "1",
      },
    ];
    // What each read looks for in its query, so an option nobody tried shows.
    const looked = new Set<string>();
    const query = URLSearchParams.prototype;
    const valuesOf = (asked: URLSearchParams, name: string): string[] => {
      looked.add(name);
      return [...asked].flatMap(([k, v]) => (k === name ? [v] : []));
    };
    vi.spyOn(query, "get").mockImplementation(function (
      this: URLSearchParams,
      name: string,
    ) {
      return valuesOf(this, name)[0] ?? null;
    });
    vi.spyOn(query, "getAll").mockImplementation(function (
      this: URLSearchParams,
      name: string,
    ) {
      return valuesOf(this, name);
    });
    vi.spyOn(query, "has").mockImplementation(function (
      this: URLSearchParams,
      name: string,
    ) {
      return valuesOf(this, name).length > 0;
    });
    const get = async (seal: string, path: string) => {
      const res = await stub.fetch("https://repo" + path, {
        headers: { Authorization: "Bearer " + seal },
      });
      return { status: res.status, text: await res.text() };
    };

    const wrong: string[] = [];
    const told = new Set<string>();
    try {
      for (const route of OBJECT_ROUTES["RepoDomain"] ?? []) {
        if (
          route.method !== "GET" ||
          !route.accepts.some((a) => a.kind === "principal") ||
          NEITHER.has(route.path)
        )
          continue;
        const named = [...route.path.matchAll(/:(\w+)/g)].map(
          (m) => m[1] ?? "",
        );
        for (const name of named)
          if (name !== "number" && name !== "commentId" && !OTHERS.has(name))
            wrong.push(`${route.path}: what does :${name} name?`);
        // Milestones have numbers of their own, and a review comment's id is a pull request's.
        const kinds =
          /^\/(issues|pulls|project-items)\b/.test(route.path) &&
          !route.path.startsWith("/pulls/comments") &&
          named.some((n) => n === "number" || n === "commentId");
        const tries = ASKED[route.path] ?? [""];
        looked.clear();
        let holds = false;
        for (const n of kinds ? ["1", "2"] : ["1"])
          for (const query of tries) {
            const path =
              route.path
                .replace(/:(number|commentId)\(\\d\+\)/, n)
                .replace(/:\w+\(\\d\+\)/g, "1")
                .replace(/:oid\b/g, A)
                .replace(/:\w+/g, "x") + query;
            const whole = await get(both, path);
            if (whole.status === 400 || whole.status === 422)
              wrong.push(`${path}: say in ASKED how to ask it. ${whole.text}`);
            for (const t of narrow) {
              if (t.words.some((w) => whole.text.includes(w))) {
                told.add(`${route.path} ${t.lacks}`);
              }
              const got = await get(t.seal, path);
              if (got.status !== whole.status || got.text !== whole.text)
                holds = true;
              const said = t.words.filter((w) => got.text.includes(w));
              if (said.length > 0)
                wrong.push(`${path}: without ${t.lacks}, told ${said.join()}`);
              if (kinds && n === t.number && got.status < 400)
                wrong.push(`${path}: without ${t.lacks}, answered`);
            }
          }
        if (holds)
          for (const name of looked)
            if (
              !NARROWS.has(name) &&
              !tries.some((q) => new URLSearchParams(q).has(name))
            )
              wrong.push(`${route.path}: try ?${name}=, or say it narrows`);
      }
    } finally {
      vi.restoreAllMocks();
    }
    expect(wrong).toEqual([]);
    // The words were there to be told: each read of both kinds tells them to a token with both.
    for (const path of [
      "/issues",
      "/issues/similar",
      "/issues/comments",
      "/issues/comments/:commentId(\\d+)",
      "/issues/:number(\\d+)/closing",
      "/issues/versions",
      "/issues/texts",
      "/project-items/projects",
      "/statuses",
      "/statuses/issues",
    ])
      for (const { lacks } of narrow)
        expect([...told], path).toContain(`${path} ${lacks}`);
  });

  it("says which permission a token lacks, the same whether or not anything was left out, and nothing where it lacks none", async () => {
    const issues = { issues: "read" } as const;
    const pulls = { pull_requests: "read" } as const;
    const reads = [
      "/issues?pulls=true",
      "/issues/similar?title=It+breaks",
      "/issues/comments",
      "/statuses",
      "/agents/now",
    ];
    for (const visibility of ["private", "public"] as const) {
      const { stub, repoId } = await repo(visibility, fakes(new Map()));
      const said = async (
        scopes: Readonly<Record<string, "read">>,
        path: string,
      ): Promise<unknown> => {
        const res = await stub.fetch("https://repo" + path, {
          headers: { Authorization: "Bearer " + (await narrowed(scopes)) },
        });
        const body: unknown = await res.json();
        return res.status === 200
          ? Reflect.get(Object(body), "withheld")
          : res.status;
      };
      const open = visibility === "public";
      const all = async (when: string) => {
        for (const path of reads) {
          const at = `${visibility}, ${when}: ${path}`;
          // What agents say isn't public because the repository is, so there it's said all the same.
          const whole = open && !/statuses|agents/.test(path);
          expect(await said(issues, path), at).toEqual(
            whole ? undefined : ["pull_requests"],
          );
          // The list of issues takes issues, whatever else is asked for with it.
          expect(await said(pulls, path), at).toEqual(
            whole ? undefined : path === reads[0] ? 403 : ["issues"],
          );
          expect(await said({ ...issues, ...pulls }, path), at).toBeUndefined();
        }
        // A list of issues alone leaves out no pull request.
        expect(await said(issues, "/issues")).toBeUndefined();
      };
      await all("empty");
      await call(stub, OWNER, "POST", "/issues", { title: "It breaks" });
      await call(stub, OWNER, "POST", "/pulls", {
        title: "It breaks",
        head: { ref: "wrap", oid: B, repoId },
        base: { ref: "main", oid: A, repoId },
      });
      for (const n of ["1", "2"])
        await call(stub, OWNER, "POST", `/issues/${n}/comments`, {
          body: "Said",
        });
      await runInDurableObject(
        stub,
        (_i: RepoDomain, state: DurableObjectState) => {
          for (const number of [1, 2])
            SaidSql.insert(
              state.storage.sql,
              9,
              {
                homeId: 1,
                statusId: number,
                at: number,
                text: "On #" + String(number),
                issue: { number },
                first: null,
              },
              { names: [], visibility },
            );
        },
      );
      await all("with both kinds");
    }
  });

  it("fills a page, and says what follows it, as if what a token doesn't read weren't there", async () => {
    const { stub, repoId } = await repo("private", fakes(new Map()));
    await call(stub, OWNER, "POST", "/issues", { title: "It breaks" });
    await call(stub, OWNER, "POST", "/pulls", {
      title: "Mend it",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    for (const n of [2, 1, 2, 2, 1, 2, 1, 2])
      await call(stub, OWNER, "POST", `/issues/${String(n)}/comments`, {
        body: "On " + String(n),
      });
    const get = async (
      scopes: Readonly<Record<string, "read" | "write">>,
      path: string,
    ) => {
      const res = await stub.fetch("https://repo" + path, {
        headers: { Authorization: "Bearer " + (await narrowed(scopes)) },
      });
      return { status: res.status, body: await res.json() };
    };
    /** Each page's comments, following `next`. */
    const pages = async (
      scopes: Readonly<Record<string, "read" | "write">>,
      query: string,
    ): Promise<number[][]> => {
      const out: number[][] = [];
      let next: string | null = "";
      while (next !== null) {
        const { body } = await get(
          scopes,
          `/issues/comments?limit=2${query}${next === "" ? "" : "&cursor=" + next}`,
        );
        const page = body as Repo.Page<Issues.CommentVal>;
        out.push(page.items.map((c) => c.commentId));
        next = page.next;
      }
      return out;
    };
    const issues = { issues: "read" } as const;
    const pulls = { pull_requests: "read" } as const;
    expect(await pages(issues, "")).toEqual([[2, 5], [7]]);
    expect(await pages(issues, "&direction=desc")).toEqual([[7, 5], [2]]);
    expect(await pages(issues, "&skip=1")).toEqual([[5, 7]]);
    expect(await pages(pulls, "")).toEqual([[1, 3], [4, 6], [8]]);
    expect(await pages({ ...issues, ...pulls }, "")).toEqual([
      [1, 2],
      [3, 4],
      [5, 6],
      [7, 8],
    ]);
    // The list's counts are of what it lists; asking for it takes issues.
    const listed = async (scopes: Readonly<Record<string, "read">>) => {
      const { body } = await get(scopes, "/issues?pulls=true&limit=1");
      const { items, next, counts } = body as Issues.Listed;
      return { items: items.map((i) => i.number), next: next !== null, counts };
    };
    expect(await listed(issues)).toMatchObject({
      items: [1],
      next: false,
      counts: { open: 1, closed: 0 },
    });
    expect(await listed({ ...issues, ...pulls })).toMatchObject({
      items: [2],
      next: true,
      counts: { open: 2, closed: 0 },
    });
    for (const [scopes, path] of [
      [pulls, "/issues?pulls=true"],
      [{ contents: "read" }, "/issues/comments"],
    ] as const)
      expect((await get(scopes, path)).status, path).toBe(403);
  });
});

describe("reach over HTTP", () => {
  it("marks whom a text asked to look now, whatever its writer's token may push", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]));
    const { stub, repoId } = await repo("public", f);
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const n = String((opened.body as Pulls.Stored).issue.number);
    const withToken = async (
      scopes: Readonly<Record<string, "read" | "write">>,
      path: string,
      body: unknown,
    ): Promise<unknown> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...user(OWNER),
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
      const res = await stub.fetch("https://repo" + path, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(201);
      const out: unknown = await res.json();
      return typeof out === "object" && out !== null && "reach" in out
        ? out.reach
        : undefined;
    };
    const told = {
      body: "@m look",
      mentions: [MEMBER],
      reach: { [MEMBER]: "now" },
    };
    const now = [{ accountId: MEMBER, act: "now" }];
    expect({
      comment: await withToken(
        { pull_requests: "write" },
        `/issues/${n}/comments`,
        told,
      ),
      pushing: await withToken(
        { pull_requests: "write", contents: "write" },
        `/issues/${n}/comments`,
        told,
      ),
      review: await withToken(
        { pull_requests: "write" },
        `/pulls/${n}/reviews`,
        { event: "COMMENT", ...told },
      ),
      person: (
        (await call(stub, OWNER, "POST", `/issues/${n}/comments`, told))
          .body as { reach?: unknown }
      ).reach,
    }).toEqual({
      comment: now,
      pushing: now,
      review: now,
      person: now,
    });
  });
});

describe("changing a repository's settings", () => {
  const SAYS: readonly Repo.Edit[] = [
    { description: "Tide tables" },
    { homepage: "https://example.com" },
    { topics: ["tides"] },
    { settings: { allowMergeCommit: false } },
    { settings: { allowSquashMerge: false } },
    { settings: { allowRebaseMerge: false, allowSquashMerge: true } },
    { settings: { allowAutoMerge: true } },
    { settings: { allowUpdateBranch: true } },
    { settings: { deleteBranchOnMerge: true } },
  ];
  /** What decides who gets in, what's shown to whom and what runs, by GitHub's name for each. */
  const ADMINS: readonly (readonly [string, Repo.Edit])[] = [
    ["name", { name: "another" }],
    ["visibility", { visibility: "private" }],
    ["default_branch", { defaultBranch: "main" }],
    ["archived", { settings: { archived: true } }],
    ["has_wiki", { settings: { hasWiki: false } }],
    ["has_issues", { settings: { hasIssues: false } }],
    ["has_projects", { settings: { hasProjects: false } }],
    ["is_template", { settings: { isTemplate: true } }],
    ["public_agent_statuses", { settings: { publicStatuses: true } }],
    [
      "secret_scanning_push_protection",
      { settings: { secretScanningPushProtection: false } },
    ],
  ];

  it("lets Maintain change what it says of itself and how it merges, and names what takes Admin (githost#1143)", async () => {
    const { stub } = await repo(
      "public",
      fakes(
        new Map([
          [MEMBER, "maintain"],
          [OTHER, "write"],
        ]),
      ),
    );
    const edit = (who: number, body: Repo.Edit) =>
      call(stub, who, "PATCH", "/", body);
    for (const says of SAYS) {
      expect((await edit(OTHER, says)).status, JSON.stringify(says)).toBe(403);
      expect((await edit(MEMBER, says)).status, JSON.stringify(says)).toBe(200);
    }
    const before = (await call(stub, OWNER, "GET", "/")).body;
    for (const [field, body] of ADMINS)
      for (const asked of [body, { ...body, description: "Not this either" }]) {
        const refused = await edit(MEMBER, asked);
        expect(refused, field).toMatchObject({
          status: 403,
          body: {
            message: `changing this repository's ${field} needs the admin role (you have maintain)`,
          },
        });
      }
    expect((await edit(MEMBER, {})).status).toBe(403);
    expect((await call(stub, OWNER, "GET", "/")).body).toEqual(before);
  });

  it("leaves an archived repository's to Admin", async () => {
    const { stub } = await repo(
      "public",
      fakes(new Map([[MEMBER, "maintain"]])),
    );
    const says = { description: "Tide tables" };
    const caches = (who: number) =>
      call(stub, who, "PUT", "/ci/caches/policy", { bytes: 8 });
    expect((await caches(MEMBER)).status).toBe(200);
    await call(stub, OWNER, "PATCH", "/", { settings: { archived: true } });
    expect(await caches(MEMBER)).toMatchObject({
      status: 403,
      body: {
        message:
          "changing an archived repository's cache limit needs the admin role (you have maintain)",
      },
    });
    expect((await caches(OWNER)).status).toBe(200);
    expect(await call(stub, MEMBER, "PATCH", "/", says)).toMatchObject({
      status: 403,
      body: {
        message:
          "changing an archived repository's description needs the admin role (you have maintain)",
      },
    });
    expect((await call(stub, OWNER, "PATCH", "/", says)).status).toBe(200);
  });
});

describe("merge over HTTP", () => {
  it("turns auto-merge off for its enabler, the pull's author, or someone who may merge: no one else", async () => {
    const { stub, repoId } = await repo(
      "public",
      fakes(new Map([[MEMBER, "read"]])),
    );
    await call(stub, OWNER, "PATCH", "/", {
      settings: { allowAutoMerge: true },
    });
    const pullBy = async (who: number, ref: string): Promise<string> => {
      const opened = await call(stub, who, "POST", "/pulls", {
        title: "Wrap " + ref,
        head: { ref, oid: B, repoId },
        base: { ref: "main", oid: A, repoId },
      });
      expect(opened.status).toBe(201);
      const n = String((opened.body as Pulls.Stored).issue.number);
      const on = await call(stub, OWNER, "PUT", "/pulls/" + n + "/auto-merge", {
        method: "squash",
      });
      expect(on.status).toBe(200);
      return n;
    };
    const owners = await pullBy(OWNER, "wrap");
    const others = await pullBy(OTHER, "theirs");
    const off = (who: number, n: string) =>
      call(stub, who, "DELETE", "/pulls/" + n + "/auto-merge");
    // A reader who neither enabled it nor opened the pull may not merge, so may not stop it.
    expect((await off(MEMBER, owners)).status).toBe(403);
    // The pull's author may, reading only (main's rule).
    expect((await off(OTHER, others)).status).toBe(204);
    expect(
      (await call(stub, null, "GET", "/pulls/" + others)).body,
    ).toMatchObject({
      autoMerge: null,
    });
  });

  it("stops a merge that waits for a queue, whichever way it's stopped: before it enters and after", async () => {
    const { stub, repoId } = await repo(
      "public",
      fakes(new Map([[MEMBER, "read"]])),
    );
    await call(stub, OWNER, "PATCH", "/", {
      settings: { allowAutoMerge: true },
    });
    await runInDurableObject(stub, (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("no context");
      Rules.put(
        context.sql,
        "main",
        {
          ...Protection.MIGRATED,
          reviews: null,
          checks: null,
          mergeQueue: {
            timeout: 60,
            grouping: "ALLGREEN",
            maxBuild: 5,
            maxMerge: 5,
            minMerge: 5,
            minWait: 60,
            method: "SQUASH",
          },
        },
        OWNER,
        Date.now(),
      );
    });
    const waiting = async (ref: string, enters: boolean): Promise<string> => {
      const opened = await call(stub, OTHER, "POST", "/pulls", {
        title: "Wrap " + ref,
        head: { ref, oid: B, repoId },
        base: { ref: "main", oid: A, repoId },
      });
      const at = "/pulls/" + String((opened.body as Pulls.Stored).issue.number);
      const on = await call(stub, OWNER, "PUT", at + "/auto-merge", {
        method: "squash",
      });
      expect(on.status).toBe(200);
      if (enters)
        expect((await call(stub, OWNER, "PUT", at + "/queue", {})).status).toBe(
          200,
        );
      return at;
    };
    const stands = async (at: string) => {
      const pull = (await call(stub, null, "GET", at)).body as Pulls.Val;
      return [pull.autoMerge, pull.queueEntry];
    };
    for (const from of ["/auto-merge", "/queue"])
      for (const enters of [false, true]) {
        const at = await waiting(from.slice(1) + String(enters), enters);
        expect((await call(stub, MEMBER, "DELETE", at + from)).status).toBe(
          403,
        );
        expect(await stands(at)).not.toEqual([null, null]);
        expect((await call(stub, OWNER, "DELETE", at + from)).status).toBe(204);
        expect(await stands(at)).toEqual([null, null]);
      }
  });

  it("takes a pull out of the merge queue for whoever queued it, its author, or someone who may merge: no one else", async () => {
    const { stub, repoId } = await repo(
      "public",
      fakes(new Map([[MEMBER, "read"]])),
    );
    await runInDurableObject(stub, (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("no context");
      Rules.put(
        context.sql,
        "main",
        {
          ...Protection.MIGRATED,
          reviews: null,
          checks: null,
          mergeQueue: {
            timeout: 60,
            grouping: "ALLGREEN",
            maxBuild: 5,
            maxMerge: 5,
            minMerge: 5,
            minWait: 60,
            method: "SQUASH",
          },
        },
        OWNER,
        Date.now(),
      );
    });
    const queued = async (who: number, ref: string): Promise<string> => {
      const opened = await call(stub, who, "POST", "/pulls", {
        title: "Wrap " + ref,
        head: { ref, oid: B, repoId },
        base: { ref: "main", oid: A, repoId },
      });
      expect(opened.status).toBe(201);
      const path =
        "/pulls/" +
        String((opened.body as Pulls.Stored).issue.number) +
        "/queue";
      expect((await call(stub, OWNER, "PUT", path, {})).status).toBe(200);
      return path;
    };
    const owners = await queued(OWNER, "wrap");
    const others = await queued(OTHER, "theirs");
    const leave = async (who: number, path: string): Promise<number> =>
      (await call(stub, who, "DELETE", path)).status;
    expect(await leave(MEMBER, owners)).toBe(403);
    expect(await leave(OTHER, others)).toBe(204);
    expect(await leave(OWNER, owners)).toBe(204);
  });

  it("shows a listed bypasser the reviews as bypassed in the merge box, and anyone else as blockers", async () => {
    const { stub, repoId } = await repo(
      "public",
      fakes(
        new Map([
          [MEMBER, "write"],
          [OTHER, "write"],
        ]),
      ),
    );
    await runInDurableObject(stub, (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("no context");
      Rules.put(
        context.sql,
        "main",
        { ...Protection.MIGRATED, bypass: [MEMBER] },
        OWNER,
        Date.now(),
      );
    });
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const box = async (who: number) =>
      (
        await call(
          stub,
          who,
          "GET",
          "/pulls/" +
            String((opened.body as Pulls.Stored).issue.number) +
            "/merge",
        )
      ).body as Merge.MergeBox;
    const rules = (bs: readonly Merge.Blocker[]) => bs.map((b) => b.rule);
    const listed = await box(MEMBER);
    expect(rules(listed.gate.blockers)).not.toContain(
      "required_pull_request_reviews",
    );
    expect(rules(listed.gate.bypassed)).toContain(
      "required_pull_request_reviews",
    );
    expect(rules((await box(OTHER)).gate.blockers)).toContain(
      "required_pull_request_reviews",
    );
  });

  it("records the enqueuer's token as they enqueue, for the closing its landing arms (githost#58)", async () => {
    const { stub, repoId } = await repo("public", fakes(new Map()));
    await runInDurableObject(stub, (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("no context");
      Rules.put(
        context.sql,
        "main",
        {
          ...Protection.MIGRATED,
          reviews: null,
          checks: null,
          mergeQueue: {
            timeout: 60,
            grouping: "ALLGREEN",
            maxBuild: 5,
            maxMerge: 5,
            minMerge: 5,
            minWait: 60,
            method: "SQUASH",
          },
        },
        OWNER,
        Date.now(),
      );
    });
    const queued = async (
      ref: string,
      headers: Record<string, string>,
    ): Promise<number> => {
      const opened = await call(stub, OWNER, "POST", "/pulls", {
        title: "Wrap " + ref,
        head: { ref, oid: B, repoId },
        base: { ref: "main", oid: A, repoId },
      });
      const n = (opened.body as Pulls.Stored).issue.number;
      const res = await stub.fetch(
        "https://repo/pulls/" + String(n) + "/queue",
        {
          method: "PUT",
          headers: { ...headers, "Content-Type": "application/json" },
          body: "{}",
        },
      );
      expect(res.status).toBe(200);
      return n;
    };
    // Signed in, so nothing narrowed them.
    const signedIn = await queued("wrap", await as(OWNER));
    const credential = await runInDurableObject(
      stub,
      (instance: RepoDomain) => {
        const sql = instance.context?.sql;
        if (sql === undefined) return undefined;
        return MergeQueueSql.selectEntry(sql, signedIn)?.by.credential;
      },
    );
    expect(credential).toEqual({
      kind: "signed-in",
      id: null,
      limited: false,
      scopes: null,
      refs: [],
      paths: [],
    });
  });

  it("reads the merge box, turns auto-merge on where allowed, shows it on the pull, and closing turns it off", async () => {
    const { stub, repoId } = await repo("public", fakes(new Map()));
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const n = String((opened.body as Pulls.Stored).issue.number);
    const box = await call(stub, OWNER, "GET", "/pulls/" + n + "/merge");
    expect(box.status).toBe(200);
    expect((box.body as Merge.MergeBox).canAutoMerge).toBe(false);
    const refused = await call(
      stub,
      OWNER,
      "PUT",
      "/pulls/" + n + "/auto-merge",
      {
        method: "squash",
      },
    );
    expect(refused.status).toBe(422);
    const allowed = await call(stub, OWNER, "PATCH", "/", {
      settings: { allowAutoMerge: true },
    });
    expect(allowed.status).toBe(200);
    const on = await call(stub, OWNER, "PUT", "/pulls/" + n + "/auto-merge", {
      method: "squash",
    });
    expect(on.status).toBe(200);
    const pull = await call(stub, null, "GET", "/pulls/" + n);
    expect((pull.body as Pulls.Val).autoMerge?.method).toBe("squash");
    const closed = await call(stub, OWNER, "PATCH", "/issues/" + n, {
      state: "closed",
    });
    expect(closed.status).toBe(200);
    const after = await call(stub, null, "GET", "/pulls/" + n);
    expect((after.body as Pulls.Val).autoMerge).toBeNull();
  });
});

describe("triage and branch reads over HTTP", () => {
  it("narrows the pickers with q, shows an issue's picks, and lists open pulls for a page of branches", async () => {
    const { stub, repoId } = await repo("public", fakes(new Map()));
    const ms = await call(stub, OWNER, "POST", "/milestones", {
      title: "Spring release",
    });
    expect(ms.status).toBe(201);
    await call(stub, OWNER, "POST", "/milestones", { title: "Autumn" });
    const issue = await call(stub, OWNER, "POST", "/issues", {
      title: "The header overlaps",
      labels: ["bug", "header"],
      milestone: 1,
    });
    const n = String((issue.body as Issues.Val).number);
    const lists = await call(stub, null, "GET", "/issues/" + n + "/lists?q=bu");
    expect(lists.status).toBe(200);
    expect(lists.body).toMatchObject({
      labels: { items: [{ name: "bug" }], total: 1 },
      milestones: { items: [], total: 0 },
      picked: { labels: ["bug", "header"], milestone: 1, assignees: [] },
    });
    // A picker's q is cut to 100 characters, as the gateway's was: a longer one still finds the
    // label its first 100 name.
    const long = "b".repeat(100);
    await call(stub, OWNER, "POST", "/issues", {
      title: "Long",
      labels: [long],
    });
    const cut = await call(
      stub,
      null,
      "GET",
      "/issues/" + n + "/lists?q=" + long + "zzz",
    );
    expect(cut.body).toMatchObject({
      labels: { items: [{ name: long }], total: 1 },
    });
    const picked = await call(stub, null, "GET", "/milestones?q=spr");
    expect(picked.body).toMatchObject({
      items: [{ title: "Spring release" }],
      total: 1,
    });
    // A state widens or narrows the search, open first.
    await call(stub, OWNER, "POST", "/milestones", {
      title: "Spring cleaning",
    });
    const shut = await call(stub, OWNER, "PATCH", "/milestones/3", {
      state: "closed",
    });
    expect(shut.status).toBe(200);
    const titles = async (state: string) =>
      (
        (await call(stub, null, "GET", "/milestones?q=spr&state=" + state))
          .body as { items: { title: string }[] }
      ).items.map((m) => m.title);
    expect(await titles("all")).toEqual(["Spring release", "Spring cleaning"]);
    expect(await titles("closed")).toEqual(["Spring cleaning"]);
    expect(await titles("open")).toEqual(["Spring release"]);
    for (const ref of ["wrap", "trim"])
      await call(stub, OWNER, "POST", "/pulls", {
        title: "Change " + ref,
        head: { ref, oid: B, repoId },
        base: { ref: "main", oid: A, repoId },
      });
    const heads = await call(
      stub,
      null,
      "GET",
      "/pulls/heads?refs=wrap,gone,trim",
    );
    expect(heads.status).toBe(200);
    const items = (heads.body as { items: Pulls.Stored[] }).items;
    expect(items.map((p) => p.head.ref)).toEqual(["trim", "wrap"]);
    // As many as it takes, in one statement.
    const most = await call(
      stub,
      null,
      "GET",
      "/pulls/heads?refs=wrap," +
        Array.from({ length: 99 }, (_, i) => "b" + String(i)).join(","),
    );
    expect(
      (most.body as { items: Pulls.Stored[] }).items.map((p) => p.head.ref),
    ).toEqual(["wrap"]);
    const tooMany = await call(
      stub,
      null,
      "GET",
      "/pulls/heads?refs=" +
        Array.from({ length: 101 }, (_, i) => "b" + String(i)).join(","),
    );
    expect(tooMany.status).toBe(400);
  });
});

describe("requested reviewers' bound", () => {
  it("refuses a request past a pull's MAX_REQUESTED reviewers and teams, whole, and reads at most that many", async () => {
    const { stub, repoId } = await repo(
      "public",
      fakes(new Map([[MEMBER, "write"]])),
    );
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wide review",
      head: { ref: "wide", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const n = (opened.body as Pulls.Stored).issue.number;
    // The pull already asks MAX_REQUESTED teams (rows written as a request would).
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        for (let t = 1; t <= MAX_REQUESTED; t++)
          PullsSql.insertReviewer(
            state.storage.sql,
            n,
            "team",
            5000 + t,
            actOf(OWNER),
            1,
          );
      },
    );
    const over = await call(
      stub,
      OWNER,
      "POST",
      "/pulls/" + String(n) + "/requested_reviewers",
      { reviewers: [MEMBER] },
    );
    expect(over.status).toBe(422);
    const counted = await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => ({
        n: PullsSql.countReviewers(state.storage.sql, n),
        read: PullsSql.selectReviewers(state.storage.sql, n),
      }),
    );
    // Refused whole: MEMBER wasn't added, and the read holds exactly the cap.
    expect(counted.n).toBe(MAX_REQUESTED);
    expect(counted.read.accounts).toEqual([]);
    expect(counted.read.teams).toHaveLength(MAX_REQUESTED);
  });
});

describe("collab caps", () => {
  it("caps every collab string and name list as main did, before anything is stored", async () => {
    const { stub, repoId } = await repo("public", fakes());
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const n = String((opened.body as Pulls.Stored).issue.number);
    const long = (k: number) => "x".repeat(k);
    const tries: [string, string, string, unknown][] = [
      [
        "POST",
        "/pulls",
        "head.ref",
        {
          title: "Long",
          head: { ref: long(1001), oid: B, repoId },
          base: { ref: "main", oid: A, repoId },
        },
      ],
      ["PUT", "/labels/" + long(101), "name", { color: "ededed" }],
      ["PATCH", "/issues/" + n, "a label name", { labels: [long(101)] }],
      ["PUT", "/labels/bug", "description", { description: long(101) }],
      ["POST", "/milestones", "title", { title: long(256) }],
      [
        "POST",
        "/milestones",
        "description",
        { title: "v1", description: long(65_537) },
      ],
      [
        "PUT",
        `/pulls/${n}/merge`,
        "commitTitle",
        { method: "merge", commitTitle: long(1025) },
      ],
      [
        "PUT",
        `/pulls/${n}/auto-merge`,
        "commitMessage",
        { method: "merge", commitMessage: long(65_537) },
      ],
      [
        "PUT",
        `/pulls/${n}/reviews/1/dismissals`,
        "message",
        { message: long(65_537) },
      ],
      [
        "POST",
        `/pulls/${n}/comments`,
        "path",
        { path: long(4097), line: 1, body: "Here." },
      ],
      [
        "POST",
        `/pulls/${n}/reviews/pending/comments`,
        "body",
        { path: "a.ts", line: 1, body: long(65_537) },
      ],
    ];
    const out: string[] = [];
    for (const [method, path, field, body] of tries) {
      const r = await call(stub, OWNER, method, path, body);
      const message = JSON.stringify(r.body);
      out.push(
        `${method} ${path.slice(0, 40)} ${String(r.status)} ${String(message.includes(field))}`,
      );
    }
    expect(out).toEqual(
      tries.map(([method, path]) => `${method} ${path.slice(0, 40)} 422 true`),
    );
  });
});

describe("the collab fixtures, replayed against the Domain", () => {
  const W = ACCOUNTS;
  const sealOf = async (
    caller: Caller,
    session: string | null = null,
  ): Promise<Record<string, string>> => {
    if (caller.kind !== "seal") return {};
    const owner = caller.as === "agent" ? W.person : null;
    const sub: Principal = {
      kind: owner === null ? "user" : "agent",
      id: W[caller.as],
      login: caller.as,
      owner,
      chain: [],
      token: null,
      grantVersion: owner === null ? null : 0,
      credential: { kind: session === null ? "signed-in" : "session" },
      session,
    };
    return {
      Authorization:
        "Bearer " +
        (await testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub })),
    };
  };
  const send = async (
    stub: DurableObjectStub<RepoDomain>,
    caller: Caller,
    method: string,
    path: string,
    body: unknown,
  ): Promise<Response> =>
    stub.fetch("https://repo" + path, {
      method,
      headers: {
        ...(await sealOf(caller)),
        ...(body === null ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    });

  /**
   * personRepo, public and person's, seeded as the fixtures' world says. Built once: the object
   * outlives a test, so the fixtures run in order over one world (each matches only what doesn't
   * depend on the ones before it).
   */
  let built: Promise<DurableObjectStub<RepoDomain>> | undefined;
  const world = (): Promise<DurableObjectStub<RepoDomain>> =>
    (built ??= build());

  async function build(): Promise<DurableObjectStub<RepoDomain>> {
    const f = fakes(new Map([[W.agent, "write"]]));
    const stub = env.RepoDomain.getByName(
      "r" + String(REPOS.personRepo),
    ) as DurableObjectStub<RepoDomain>;
    await runInDurableObject(stub, (instance: RepoDomain) => {
      instance.ports = f.ports;
    });
    const construct = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "construct", anonymous: true },
    });
    const made = await stub.fetch("https://repo/", {
      method: "POST",
      headers: { Authorization: "Bearer " + construct },
      body: JSON.stringify({
        repoId: REPOS.personRepo,
        ownerId: W.person,
        tenantId: W.person,
        name: "web",
        visibility: "public",
      }),
    });
    expect(made.status).toBe(201);
    const person: Caller = { kind: "seal", as: "person" };
    const seeds: readonly [Caller, string, string, unknown][] = [
      [
        person,
        "POST",
        "/issues",
        { title: "The header overlaps on narrow screens", labels: ["bug"] },
      ],
      [
        { kind: "seal", as: "agent" },
        "POST",
        "/pulls",
        {
          title: "Wrap the header",
          head: {
            ref: "wrap-header",
            oid: "d".repeat(40),
            repoId: REPOS.personRepo,
          },
          base: { ref: "main", oid: "a".repeat(40), repoId: REPOS.personRepo },
        },
      ],
      [person, "PATCH", "/issues/1", { body: "On 390 px." }],
      [person, "POST", "/issues/1/comments", { body: "The token is hunter2." }],
      [person, "PATCH", "/issues/comments/1", { body: "(token removed)" }],
    ];
    for (const [caller, method, path, body] of seeds) {
      const res = await send(stub, caller, method, path, body);
      expect(res.status, method + " " + path).toBeLessThan(300);
      await res.body?.cancel();
    }
    return stub;
  }

  /** CI_RUNS_WORLD, made as the trigger will make it, once, after CI_FIXTURES (no route makes a run). */
  let runsSeeded: Promise<void> | undefined;
  const seedRuns = (stub: DurableObjectStub<RepoDomain>): Promise<void> =>
    (runsSeeded ??= runInDurableObject(stub, (_i: RepoDomain, state) => {
      const { workflow, run, jobs } = CI_RUNS_WORLD;
      state.storage.transactionSync(() => {
        const sql = state.storage.sql;
        const wf = CiRunsSql.registerWorkflow(
          sql,
          run.repoId,
          workflow,
          run.createdAt,
        );
        const made = CiRunsSql.insertRun(
          sql,
          run.repoId,
          {
            ...run,
            workflowId: wf.workflowId,
            act: Acts.NOBODY,
            after: undefined,
          },
          run.createdAt,
        );
        for (const j of jobs)
          CiSql.insertCheck(
            sql,
            run.repoId,
            {
              ...j,
              output: null,
              job: {
                runId: made.runId,
                suiteId: made.suiteId,
                attempt: made.attempt,
                key: j.name,
                needs: j.needs,
              },
            },
            j.createdAt,
          );
      });
    }));

  for (const f of [
    ...Object.values(COLLAB_FIXTURES),
    ...Object.values(CI_FIXTURES),
    ...Object.values(CI_RUN_FIXTURES),
    ...Object.values(PROTECTION_FIXTURES),
    ...Object.values(COMMITS_FIXTURES),
    ...Object.values(WATCHES_FIXTURES),
    ...Object.values(OVERLAPS_FIXTURES),
    ...Object.values(FORKS_FIXTURES),
  ]) {
    it(f.name, async () => {
      const stub = await world();
      if (Object.values(CI_RUN_FIXTURES).some((r) => r.name === f.name))
        await seedRuns(stub);
      await expectFixtureAnswer(
        f,
        await send(stub, f.caller, f.method, f.path, f.body),
      );
    });
  }

  it("a write keeps the run an agent says it's from, unless its credential is a session's own (githost#127)", async () => {
    const stub = await world();
    const RUN = "0123456789abcdef0123";
    const OWN = "fedcba9876543210fedc";
    const say = async (
      as: "agent" | "person",
      session: string | null,
      run: string,
    ): Promise<number> => {
      const res = await stub.fetch("https://repo/issues/1/comments", {
        method: "POST",
        headers: {
          ...(await sealOf({ kind: "seal", as }, session)),
          "Content-Type": "application/json",
          [RUN_HEADER]: run,
        },
        body: JSON.stringify({ body: "I chose the slower way because…" }),
      });
      expect(res.status).toBe(201);
      return (await res.json<Issues.CommentVal>()).commentId;
    };
    const named = await say("agent", null, RUN);
    const both = await say("agent", OWN, RUN);
    const persons = await say("person", null, RUN);
    // Not a run's id: the words are taken, with no link.
    const odd = await say("agent", null, "../../settings");
    const shown = async (caller: Caller): Promise<unknown[]> =>
      Promise.all(
        [named, both, persons, odd].map(async (id) => {
          const res = await send(
            stub,
            caller,
            "GET",
            `/issues/comments/${String(id)}`,
            null,
          );
          return (await res.json<Issues.CommentVal>()).session;
        }),
      );
    // Its person, who may open its sessions.
    expect(await shown({ kind: "seal", as: "person" })).toEqual([
      RUN,
      OWN,
      undefined,
      undefined,
    ]);
    expect(await shown({ kind: "anonymous" })).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe("mods' runs over HTTP", () => {
  it("are read signed out on a public repository, and a private one's are refused to outsiders", async () => {
    const pub = await repo("public", fakes());
    const runs = await call(pub.stub, null, "GET", "/push-hooks");
    expect(runs.status).toBe(200);
    expect(runs.body).toMatchObject({ mods: [], runs: [] });
    const priv = await repo("private", fakes());
    expect((await call(priv.stub, null, "GET", "/push-hooks")).status).toBe(
      404,
    );
  });
});

describe("what a repository's mods may send, over HTTP", () => {
  it("is an administrator's to grant and to widen; a writer lists it and takes it back", async () => {
    const ADMIN = OTHER;
    const { stub } = await repo(
      "private",
      fakes(
        new Map([
          [MEMBER, "write"],
          [ADMIN, "admin"],
        ]),
      ),
    );
    await runInDurableObject(stub, async (instance: RepoDomain) => {
      const context = instance.initContext(reads(env.directory));
      if (context === undefined) throw new Error("not constructed");
      await CiSecretsOps.putSecret(
        { context, claims: undefined, iss: undefined },
        "TOKEN",
        await CiSecretsOps.sealedFor(context, "v"),
        1,
      );
    });
    const path = "/push-hooks/secrets/TOKEN";
    const first = {
      mods: ["triage.ts"],
      origins: ["https://api.example.com"],
    };
    const wider = {
      mods: ["triage.ts"],
      origins: ["https://api.example.com", "https://elsewhere.example.com"],
    };
    const origins = async (): Promise<unknown> => {
      const listed = await call(stub, MEMBER, "GET", "/push-hooks/secrets");
      expect(listed.status).toBe(200);
      return (listed.body as { secrets: { origins: string[] }[] }).secrets.map(
        (s) => s.origins,
      );
    };
    const onToken = async (secrets: "read" | "write"): Promise<number> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...user(ADMIN),
          token: {
            id: "t1",
            scopes: { contents: "write", secrets },
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
        },
      });
      const res = await stub.fetch("https://repo" + path, {
        method: "PUT",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(wider),
      });
      await res.text();
      return res.status;
    };

    // A new grant: not a writer's, nor an administrator's on a token that can't write secrets.
    expect((await call(stub, MEMBER, "PUT", path, first)).status).toBe(403);
    expect(await onToken("read")).toBe(403);
    expect(await origins()).toEqual([]);
    expect((await call(stub, ADMIN, "PUT", path, first)).status).toBe(201);
    // Nor are new origins for one that's granted.
    expect((await call(stub, MEMBER, "PUT", path, wider)).status).toBe(403);
    expect(await onToken("read")).toBe(403);
    expect(await origins()).toEqual([first.origins]);
    expect(await onToken("write")).toBe(204);
    expect(await origins()).toEqual([wider.origins]);
    // Taking it back only narrows.
    expect((await call(stub, MEMBER, "DELETE", path)).status).toBe(204);
    expect(await origins()).toEqual([]);

    // Deleting the secret ends it too: one a writer sets later under its name isn't the mods'.
    expect((await call(stub, ADMIN, "PUT", path, first)).status).toBe(201);
    await runInDurableObject(stub, async (instance: RepoDomain) => {
      const context = instance.initContext(reads(env.directory));
      if (context === undefined) throw new Error("not constructed");
      const access = { context, claims: undefined, iss: undefined };
      CiSecretsOps.deleteSecret(access, "TOKEN", 2);
      const again = await CiSecretsOps.sealedFor(context, "w");
      await CiSecretsOps.putSecret(access, "TOKEN", again, 3);
    });
    expect(await origins()).toEqual([]);
  });
});

describe("merge routes for someone who can't read", () => {
  it("answer can()'s refusal for a pull that doesn't exist, as for one that does: nothing says which", async () => {
    const { stub, repoId } = await repo("private", fakes());
    await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const there = await call(stub, OTHER, "GET", "/pulls/1/merge");
    const missing = await call(stub, OTHER, "GET", "/pulls/999/merge");
    expect(there.status).toBe(404);
    expect(missing).toEqual(there);
    // A reader still learns it isn't there.
    expect(
      (await call(stub, OWNER, "GET", "/pulls/999/merge")).body,
    ).toMatchObject({
      message: "pull request 999 not found",
    });
  });
});

describe("what agents said, over HTTP", () => {
  const AGENT = 2 ** 40 + 7;
  const STRANGE = 2 ** 40 + 8;
  const HOME = 55;
  const agent = async (
    id: number,
    scopes: Readonly<Record<string, "read" | "write">> = { issues: "write" },
  ): Promise<Record<string, string>> => ({
    Authorization:
      "Bearer " +
      (await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...user(id),
          kind: "agent",
          login: "mona/a" + String(id),
          owner: HOME,
          chain: [HOME],
          grantVersion: 0,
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
      })),
    "Content-Type": "application/json",
  });
  const said = (statusId: number, number: number, homeId = HOME) => ({
    homeId,
    statusId,
    at: statusId * 10,
    text: "On " + String(number),
    issue: { number },
  });
  const send = async (
    stub: DurableObjectStub<RepoDomain>,
    headers: Record<string, string>,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> => {
    const res = await stub.fetch("https://repo" + path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    const parsed: unknown = text === "" ? null : JSON.parse(text);
    return { status: res.status, body: parsed };
  };
  const texts = async (
    stub: DurableObjectStub<RepoDomain>,
    who: number | null,
    q: string,
  ): Promise<unknown> => {
    const r = await call(stub, who, "GET", "/statuses" + q);
    if (r.status !== 200) return r.status;
    const list: unknown = Reflect.get(Object(r.body), "statuses");
    if (!Array.isArray(list)) throw new Error("not a statuses answer");
    return list.map((x): unknown => Reflect.get(Object(x), "text"));
  };

  /** What an administrator chose: whether whoever reads the repository reads its agents' statuses. */
  const show = async (
    stub: DurableObjectStub<RepoDomain>,
    publicStatuses: boolean,
  ): Promise<number> =>
    (await call(stub, OWNER, "PATCH", "/", { settings: { publicStatuses } }))
      .status;

  /** The owner's Tenant, where the agents' roles are asked: gives or takes one's role here. */
  const tenantRoles = async (repoId: number) => {
    const service = async (purpose: string, iss: "auth" | "repo") => ({
      Authorization:
        "Bearer " +
        (await testSeal({
          iss,
          key: iss === "auth" ? TEST_KEYS.authPrivate : TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose, anonymous: true },
        })),
      "Content-Type": "application/json",
    });
    const tenant = env.TenantDomain.getByName("t" + String(OWNER));
    const made = await tenant.fetch("https://tenant/", {
      method: "POST",
      headers: await service("construct", "auth"),
      body: JSON.stringify({
        tenantId: OWNER,
        kind: "User",
        firstOwner: null,
      }),
    });
    // Made once: this file's tests share it.
    expect([201, 409], await made.text()).toContain(made.status);
    return (id: number, given: boolean) =>
      runInDurableObject(tenant, (_i: unknown, state: DurableObjectState) => {
        const { sql } = state.storage;
        sql.exec(
          "INSERT OR IGNORE INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at) VALUES (?, ?, ?, 'public', 0, 0)",
          repoId,
          "web" + String(repoId),
          OWNER,
        );
        // Who has access changes only inside an audited act.
        AuditSql.act(state.storage, { actor: Audit.NOBODY, now: 1 }, () => {
          if (given)
            sql.exec(
              "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, 'write')",
              repoId,
              id,
            );
          else sql.exec("DELETE FROM access WHERE account_id = ?", id);
        });
      });
  };

  type Named = Pick<Status.NamedIn, "repoId" | "statusId">;
  type Open = Extract<Status.Newest, { reads: false }>["open"];

  /**
   * SaidClient.newest as `who` (null: a stranger), its home answering as it does anyone who doesn't
   * read the agent's statuses: the repositories to ask, each with the status that last named it, and
   * the newest its scope may show them.
   */
  const newestFor = async (
    named: readonly Named[],
    who: number | null,
    open: Open = null,
  ): Promise<SaidClient.Newest | null> => {
    const user = { emoji: null, expiresAt: null, limited: false, scope: null };
    const answer: Status.Newest = {
      reads: false,
      named: named.map((n) => ({ ...n, user })),
      open,
    };
    const seal = (await as(who)).Authorization?.slice("Bearer ".length);
    return await SaidClient.newest(
      {
        TenantDomain: {
          getByName: () => ({
            fetch: () => Promise.resolve(Response.json(answer)),
          }),
        },
        token: undefined,
      },
      { tenantId: HOME },
      { RepoDomain: env.RepoDomain, token: seal },
      AGENT,
    );
  };

  it("is for those with a role here until an administrator shows it to everyone, and never shows them what was said while they couldn't read the repository", async () => {
    const { stub } = await repo(
      "public",
      fakes(
        new Map([
          [AGENT, "write"],
          [MEMBER, "read"],
        ]),
      ),
    );
    const mine = await agent(AGENT);
    const one = async (who: number | null, id: number) =>
      (await call(stub, who, "GET", "/statuses/55/" + String(id))).status;
    const move = async (visibility: string) =>
      (await call(stub, OWNER, "PATCH", "/", { visibility })).status;
    expect(await send(stub, mine, "POST", "/statuses", said(1, 7))).toEqual({
      status: 201,
      body: { visibility: "public", open: false, shown: true },
    });
    // Being public gives no role: neither a stranger nor someone signed in reads it, or is told why.
    for (const who of [null, OTHER]) {
      for (const q of ["", "?number=7", "?newest=true"])
        expect(await texts(stub, who, q)).toEqual([]);
      expect(await one(who, 1)).toBe(404);
    }
    for (const who of [OWNER, MEMBER]) {
      expect(await texts(stub, who, "")).toEqual(["On 7"]);
      expect(await one(who, 1)).toBe(200);
    }
    expect(await show(stub, true)).toBe(200);
    for (const who of [null, OTHER]) {
      expect(await texts(stub, who, "?number=7")).toEqual(["On 7"]);
      expect(await one(who, 1)).toBe(200);
    }
    // Made private, and public again: off until someone chooses it again.
    expect(await move("private")).toBe(200);
    expect(await show(stub, true)).toBe(422);
    await send(stub, mine, "POST", "/statuses", said(2, 8));
    expect(await move("public")).toBe(200);
    expect(await texts(stub, null, "")).toEqual([]);
    expect(await show(stub, true)).toBe(200);
    expect(await texts(stub, null, "")).toEqual(["On 7"]);
    expect(await one(null, 2)).toBe(404);
    expect(await texts(stub, MEMBER, "")).toEqual(["On 8", "On 7"]);
    // One kept before githost kept who could read the repository then.
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE said SET visibility = NULL");
      },
    );
    expect(await texts(stub, null, "")).toEqual([]);
    expect(await texts(stub, MEMBER, "")).toEqual(["On 8", "On 7"]);
    await send(stub, mine, "POST", "/statuses", said(3, 9));
    expect(await texts(stub, null, "")).toEqual(["On 9"]);
    expect(await show(stub, false)).toBe(200);
    expect(await texts(stub, null, "")).toEqual([]);
  });

  it("shows a token for issues alone, or for pull requests alone, only what names nothing of the other kind here", async () => {
    const { stub, repoId } = await repo(
      "private",
      fakes(
        new Map([
          [AGENT, "write"],
          [STRANGE, "write"],
        ]),
      ),
    );
    const role = await tenantRoles(repoId);
    for (const id of [AGENT, STRANGE]) await role(id, true);
    await call(stub, OWNER, "POST", "/issues", { title: "It breaks" });
    await call(stub, OWNER, "POST", "/pulls", {
      title: "Mend it",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const { name } = await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        const row = RepoSql.select(state.storage.sql);
        if (row === undefined) throw new Error("no repository");
        return row;
      },
    );
    const issues = { issues: "read" } as const;
    const pulls = { pull_requests: "read" } as const;
    const many = Array.from({ length: 21 }, (_, n) => `#${String(n + 1)}`);
    /** What each says, the number it's listed under, the one it names first elsewhere, and who reads it. */
    const all: readonly (readonly [
      text: string,
      number: number | null,
      first: string | null,
      reads: "issues" | "pulls" | "either" | "both",
    ])[] = [
      ["Mending #1", 1, null, "issues"],
      ["Reviewing #2", 2, null, "pulls"],
      ["#1, which #2 mends", 1, null, "both"],
      ["#2, for #1", 2, null, "both"],
      [`#1: see mona/${name}/pull/2`, 1, null, "both"],
      [`#1: see http://127.0.0.1:8787/mona/${name}/issues/2`, 1, null, "both"],
      // By a name it had: whose it is can't be told, but it's a pull request's number here.
      ["#1, as mona/before#2 has it", 1, null, "both"],
      ["#1, as mona/before#40 has it", 1, null, "issues"],
      ["#1 isn&#39;t done", 1, null, "issues"],
      ["#1, once #99 is in", 1, null, "both"],
      ["#99 is gone", 99, null, "both"],
      ["Many: " + many.join(" "), 1, null, "both"],
      // It names an issue elsewhere first, and this repository beside it.
      [`mona/other#2, as in mona/${name}`, null, "mona/other", "either"],
      [`#2, as in mona/${name}`, null, "mona/other", "pulls"],
      [`mona/other#40, as in mona/${name}#1`, 1, "mona/other", "issues"],
    ];
    const at = Date.now() - 1000;
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        for (const [n, [text, number, first]] of all.entries())
          SaidSql.insert(
            state.storage.sql,
            n % 2 === 0 ? AGENT : STRANGE,
            {
              homeId: HOME,
              statusId: n + 1,
              at: at + n,
              text,
              issue: number === null ? null : { number },
              first:
                first === null ? null : { repo: first, repoId: 999, number: 2 },
            },
            { names: [], visibility: "private" },
          );
      },
    );
    const read = async (
      scopes: Readonly<Record<string, "read">>,
      path: string,
    ) => {
      const { status, body } = await send(
        stub,
        { Authorization: "Bearer " + (await narrowed(scopes)) },
        "GET",
        path,
      );
      const list: unknown = Reflect.get(Object(body), "statuses");
      return {
        status,
        texts: Array.isArray(list)
          ? list.map((x): unknown => Reflect.get(Object(x), "text"))
          : [],
        next: Reflect.get(Object(body), "next") as unknown,
      };
    };
    const newest = all.toReversed();
    for (const [kind, scopes] of [
      ["issues", issues],
      ["pulls", pulls],
    ] as const) {
      const may = newest.flatMap(([text, , , reads]) =>
        reads === kind || reads === "either" ? [text] : [],
      );
      const list = await read(scopes, "/statuses");
      expect(list, kind).toMatchObject({ status: 200, texts: may });
      for (const [n, [text]] of all.entries())
        expect(
          (await read(scopes, `/statuses/${String(HOME)}/${String(n + 1)}`))
            .status,
          `${kind}: ${text}`,
        ).toBe(may.includes(text) ? 200 : 404);
      // A page is filled past what's left out of it.
      const first = await read(scopes, "/statuses?limit=2");
      expect(first.texts).toEqual(may.slice(0, 2));
      expect(first.next).not.toBeNull();
      // Listed under a number of the other kind, it's as if nobody had said anything.
      const other = kind === "issues" ? 2 : 1;
      expect(await read(scopes, `/statuses?number=${String(other)}`)).toEqual({
        status: 200,
        texts: [],
        next: null,
      });
    }
    // The Agents page: each agent's newest that may be shown, from its last few.
    expect((await read(issues, "/agents/now")).texts).toEqual([
      "mona/other#40, as in mona/" + name + "#1",
      "#1, as mona/before#40 has it",
    ]);
    expect((await read(pulls, "/agents/now")).texts).toEqual([
      "#2, as in mona/" + name,
      "mona/other#2, as in mona/" + name,
    ]);
    const both = { ...issues, ...pulls };
    expect((await read(both, "/statuses")).texts).toEqual(
      newest.map(([text]) => text),
    );
    expect((await read(both, "/agents/now")).texts).toEqual(
      newest.slice(0, 2).map(([text]) => text),
    );
    for (const path of ["/statuses", "/statuses/55/1", "/agents/now"])
      expect((await read({ contents: "read" }, path)).status, path).toBe(403);
  });

  it("shows a token for one kind what names the other, in a public repository, only once everyone is shown it", async () => {
    const { stub, repoId } = await repo("public", fakes(new Map()));
    await (
      await tenantRoles(repoId)
    )(AGENT, true);
    await call(stub, OWNER, "POST", "/issues", { title: "It breaks" });
    await call(stub, OWNER, "POST", "/pulls", {
      title: "Mend it",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        for (const number of [1, 2])
          SaidSql.insert(
            state.storage.sql,
            AGENT,
            {
              homeId: HOME,
              statusId: number,
              at: Date.now() - 10 + number,
              text: "On #" + String(number),
              issue: { number },
              first: null,
            },
            { names: [], visibility: "public" },
          );
      },
    );
    const read = async (kind: string, path: string): Promise<unknown> => {
      const { status, body } = await send(
        stub,
        { Authorization: "Bearer " + (await narrowed({ [kind]: "read" })) },
        "GET",
        path,
      );
      const list: unknown = Reflect.get(Object(body), "statuses");
      return Array.isArray(list)
        ? list.map((x): unknown => Reflect.get(Object(x), "text"))
        : status;
    };
    const kinds = [
      ["issues", "On #1", 1, 2],
      ["pull_requests", "On #2", 2, 1],
    ] as const;
    for (const [kind, text, own, other] of kinds) {
      expect(await read(kind, "/statuses"), kind).toEqual([text]);
      expect(await read(kind, "/agents/now"), kind).toEqual([text]);
      expect(await read(kind, "/statuses/55/" + String(own))).toBe(200);
      expect(await read(kind, "/statuses/55/" + String(other))).toBe(404);
    }
    // One with neither is a visitor's.
    expect(await read("contents", "/statuses")).toEqual([]);
    expect(await read("contents", "/agents/now")).toBe(404);
    expect(await show(stub, true)).toBe(200);
    for (const kind of ["issues", "pull_requests", "contents"]) {
      expect(await read(kind, "/statuses"), kind).toEqual(["On #2", "On #1"]);
      expect(await read(kind, "/agents/now"), kind).toEqual(["On #2"]);
    }
  });

  it("takes a status, and its removal, as writing what it's listed under", async () => {
    const { stub, repoId } = await repo(
      "private",
      fakes(new Map([[AGENT, "write"]])),
    );
    await call(stub, OWNER, "POST", "/issues", { title: "It breaks" });
    await call(stub, OWNER, "POST", "/pulls", {
      title: "Mend it",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const issues = await agent(AGENT, { issues: "write" });
    const pulls = await agent(AGENT, { pull_requests: "write" });
    for (const [number, own, other] of [
      [1, issues, pulls],
      [2, pulls, issues],
    ] as const) {
      const def = said(number, number);
      const at = "/statuses/55/" + String(number);
      expect((await send(stub, other, "POST", "/statuses", def)).status).toBe(
        403,
      );
      expect((await send(stub, own, "POST", "/statuses", def)).status).toBe(
        201,
      );
      expect((await send(stub, other, "DELETE", at)).status).toBe(403);
      // The agent's home isn't here to be told, so what's judged is that it gets that far.
      expect((await send(stub, own, "DELETE", at)).status).not.toBe(403);
    }
  });

  it("gives the Agents page each agent's newest of the last day that can be shown, and the same to a member as to a stranger", async () => {
    const QUIET = 2 ** 40 + 9;
    const { stub, repoId } = await repo(
      "public",
      fakes(
        new Map([
          [AGENT, "write"],
          [STRANGE, "write"],
          [QUIET, "write"],
          [MEMBER, "read"],
        ]),
      ),
    );
    const role = await tenantRoles(repoId);
    for (const id of [AGENT, STRANGE]) await role(id, true);
    const at = Date.now();
    const say = async (
      who: number,
      statusId: number,
      text: string,
      ago = 0,
    ): Promise<void> => {
      const r = await send(stub, await agent(who), "POST", "/statuses", {
        ...said(statusId, 7),
        at: at - ago + statusId,
        text,
      });
      expect(r.status, text).toBe(201);
    };
    const now = async (who: number | null): Promise<unknown> => {
      const r = await call(stub, who, "GET", "/agents/now");
      if (r.status !== 200) return r.status;
      const list: unknown = Reflect.get(Object(r.body), "statuses");
      return Array.isArray(list)
        ? list.map((x): unknown => Reflect.get(Object(x), "text"))
        : list;
    };
    expect(await now(MEMBER)).toEqual([]);
    await say(AGENT, 1, "Reading");
    await say(AGENT, 2, "Writing");
    await say(STRANGE, 3, "Yesterday's", 2 * 86_400_000);
    // Readable by its rule, with no role in the repository as the owner's Tenant has it.
    await say(QUIET, 4, "Passing by");
    expect(await now(MEMBER)).toEqual(["Writing"]);
    for (const who of [null, OTHER]) expect(await now(who)).toBe(404);
    expect(await show(stub, true)).toBe(200);
    for (const who of [null, OTHER, MEMBER, OWNER])
      expect(await now(who)).toEqual(["Writing"]);
    // One that can't be shown isn't, nor one removed: the one before stands.
    await say(AGENT, 5, "Left out");
    await say(STRANGE, 6, "Testing");
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE said SET names = '' WHERE status_id = 5",
        );
      },
    );
    for (const who of [null, MEMBER])
      expect(await now(who)).toEqual(["Testing", "Writing"]);
    expect(
      (await send(stub, await agent(AGENT), "DELETE", "/statuses/55/2")).status,
    ).toBe(204);
    expect(await now(null)).toEqual(["Testing", "Reading"]);
    await role(AGENT, false);
    expect(await now(null)).toEqual(["Testing"]);
    // Said while nobody else could read the repository: for its members there, for nobody here.
    expect(
      (await call(stub, OWNER, "PATCH", "/", { visibility: "private" })).status,
    ).toBe(200);
    await say(STRANGE, 7, "In private");
    expect(await now(MEMBER)).toEqual(["In private"]);
    expect(
      (await call(stub, OWNER, "PATCH", "/", { visibility: "public" })).status,
    ).toBe(200);
    expect(await now(MEMBER)).toEqual(["In private"]);
    expect(await now(null)).toBe(404);
    // Open again: it was never theirs to read, so it's off the page for members too.
    expect(await show(stub, true)).toBe(200);
    for (const who of [null, MEMBER])
      expect(await now(who)).toEqual(["Testing"]);
  });

  it("shown on an internal repository, is for anyone signed in", async () => {
    const { stub } = await repo("internal", fakes(new Map([[AGENT, "write"]])));
    await send(stub, await agent(AGENT), "POST", "/statuses", said(1, 7));
    expect(await texts(stub, OTHER, "")).toEqual([]);
    expect(await show(stub, true)).toBe(200);
    expect(await texts(stub, OTHER, "")).toEqual(["On 7"]);
    expect(await texts(stub, null, "")).toBe(404);
  });

  it("keeps one from an agent with a role here and issues:write", async () => {
    const f = fakes(new Map([[AGENT, "write"]]));
    const { stub } = await repo("public", f);
    expect(await show(stub, true)).toBe(200);
    const mine = await agent(AGENT);
    const kept = await send(stub, mine, "POST", "/statuses", said(1, 7));
    expect(kept).toEqual({
      status: 201,
      body: { visibility: "public", open: true, shown: true },
    });
    // Again, as a retry would: kept once.
    await send(stub, mine, "POST", "/statuses", said(1, 7));
    await send(stub, mine, "POST", "/statuses", said(2, 8));
    expect(await texts(stub, null, "")).toEqual(["On 8", "On 7"]);
    expect(await texts(stub, null, "?number=7")).toEqual(["On 7"]);
    expect(await texts(stub, null, "?newest=true")).toEqual(["On 8"]);
    expect(await texts(stub, null, "?limit=1")).toEqual(["On 8"]);
    expect(await texts(stub, null, "?agentId=" + String(AGENT))).toEqual([
      "On 8",
      "On 7",
    ]);
    const refusal = async (
      headers: Record<string, string>,
      body: unknown,
    ): Promise<unknown> => {
      const r = await send(stub, headers, "POST", "/statuses", body);
      return [r.status, Reflect.get(Object(r.body), "type")];
    };
    // A public repository's readers may comment, but not an agent with no role there.
    expect(await refusal(await agent(STRANGE), said(1, 7))).toEqual([
      403,
      "forbidden",
    ]);
    expect(
      await refusal(await agent(AGENT, { issues: "read" }), said(5, 7)),
    ).toEqual([403, "forbidden"]);
    expect(await refusal(mine, said(5, 7, 56))).toEqual([403, "not-an-agent"]);
    expect(
      await refusal(
        { ...(await as(OWNER)), "Content-Type": "application/json" },
        said(5, 7),
      ),
    ).toEqual([403, "not-an-agent"]);
    expect(await texts(stub, null, "")).toEqual(["On 8", "On 7"]);
  });

  it("gives whoever doesn't read an agent's statuses its newest that a repository they read shows them, never an older one in its place", async () => {
    // Four private repositories, each given the status that last named it, newest first: MEMBER has a
    // role only in the fourth.
    const asked: Named[] = [];
    const stubs: DurableObjectStub<RepoDomain>[] = [];
    for (const statusId of [4, 3, 2, 1]) {
      const { stub, repoId } = await repo(
        "private",
        fakes(
          new Map([
            [AGENT, "write"],
            ...(statusId === 1 ? [[MEMBER, "read"] as const] : []),
          ]),
        ),
      );
      const kept = await send(
        stub,
        await agent(AGENT),
        "POST",
        "/statuses",
        said(statusId, 7),
      );
      expect(kept.status).toBe(201);
      asked.push({ repoId, statusId });
      stubs.push(stub);
    }
    const fourth = asked[3];
    if (fourth === undefined) throw new Error("four repositories");
    expect(await newestFor(asked, MEMBER)).toMatchObject({
      from: "repo",
      repoId: fourth.repoId,
      said: { statusId: 1, text: "On 7", removed: null },
    });
    // Asked in each for the status that last named it: a newer one there that isn't it is never shown
    // in its place, nor an older one.
    expect(
      await newestFor([{ repoId: fourth.repoId, statusId: 9 }], MEMBER),
    ).toBeNull();
    for (const who of [OTHER, null])
      expect(await newestFor(asked, who), String(who)).toBeNull();
    // One its home shows them: the newer of the two is their newest.
    const open = (at: number): Open => ({
      id: 8,
      at,
      agentId: AGENT,
      session: null,
      text: "Open",
      issue: null,
      removed: null,
      sessionNow: null,
      agentNow: null,
      user: {
        emoji: null,
        expiresAt: null,
        limited: false,
        scope: { kind: "public" },
      },
    });
    const newer = { from: "home", status: { text: "Open" } };
    const copy = { from: "repo", said: { statusId: 1 } };
    const later = Date.now() + 60_000;
    expect(await newestFor(asked, MEMBER, open(later))).toMatchObject(newer);
    expect(await newestFor(asked, MEMBER, open(0))).toMatchObject(copy);
    expect(await newestFor(asked, null, open(0))).toMatchObject(newer);
    // Removed there, it's null, as at its home: not the next one down.
    const last = stubs[3];
    if (last === undefined) throw new Error("four repositories");
    expect((await call(last, OWNER, "DELETE", "/statuses/55/1")).status).toBe(
      204,
    );
    expect(await newestFor(asked, MEMBER)).toBeNull();
  });

  it("shows one only while every other repository its words name is public, and to whoever has no role only while each shows them to everyone too", async () => {
    const f = fakes(
      new Map([
        [AGENT, "write"],
        [MEMBER, "triage"],
      ]),
    );
    const { stub, repoId } = await repo("public", f);
    expect(await show(stub, true)).toBe(200);
    await applyDirectory(env.directory);
    // acme (901) has a public repository that shows everyone its statuses and one that doesn't, a private
    // and an internal one, an agent, and this one, web.
    const ACME = 901;
    const [OPEN, SHUT, INSIDE, QUIET] = [90_001, 90_002, 90_003, 90_005];
    const row = (id: number, name: string) => [
      env.directory
        .prepare(
          "INSERT OR REPLACE INTO repos (id, owner_id, name, name_lc, created_at, state, at) VALUES (?, ?, ?, ?, 0, 'ready', 0)",
        )
        .bind(id, ACME, name, name),
      env.directory
        .prepare(
          "INSERT OR REPLACE INTO repo_tenants (id, tenant) VALUES (?, ?)",
        )
        .bind(id, ACME),
    ];
    await env.directory.batch([
      env.directory
        .prepare(
          "INSERT OR REPLACE INTO accounts (id, login, login_lc, type, created_at) VALUES (?, 'acme', 'acme', 'Organization', 0)",
        )
        .bind(ACME),
      env.directory
        .prepare(
          "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'scout', 'scout')",
        )
        .bind(AGENT_IDS + 901, ACME),
      ...row(repoId, "web"),
      ...row(OPEN, "open"),
      ...row(SHUT, "shut"),
      ...row(INSIDE, "inside"),
      ...row(QUIET, "quiet"),
    ]);
    const tenant = env.TenantDomain.getByName("t" + String(ACME));
    const service = async (purpose: string, iss: "auth" | "repo") => ({
      Authorization:
        "Bearer " +
        (await testSeal({
          iss,
          key: iss === "auth" ? TEST_KEYS.authPrivate : TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose, anonymous: true },
        })),
      "Content-Type": "application/json",
    });
    const made = await tenant.fetch("https://tenant/", {
      method: "POST",
      headers: await service("construct", "auth"),
      body: JSON.stringify({
        tenantId: ACME,
        kind: "Organization",
        firstOwner: OWNER,
      }),
    });
    expect(made.status).toBe(201);
    await made.text();
    for (const [id, name, visibility, publicStatuses] of [
      [OPEN, "open", "public", true],
      [SHUT, "shut", "private", false],
      // As one would be whose facts arrived late: never shown while it isn't public.
      [INSIDE, "inside", "internal", true],
      [QUIET, "quiet", "public", false],
    ] as const) {
      const told = await tenant.fetch("https://tenant/replication/deliver", {
        method: "POST",
        headers: await service("replication", "repo"),
        body: JSON.stringify({
          stream: { kind: "repo", id },
          events: [
            {
              type: "repo/created",
              seq: 1,
              at: 1,
              repoId: id,
              name,
              ownerId: ACME,
              visibility,
            },
            {
              type: "repo/facts",
              ...PLAIN_FACTS,
              seq: 2,
              at: 1,
              repoId: id,
              description: null,
              defaultBranch: null,
              parentId: null,
              updatedAt: 1,
              pushedAt: null,
              lastPush: null,
              refs: 0,
              openPulls: 0,
              publicStatuses,
            },
          ],
        }),
      });
      expect(told.status, await told.text()).toBeLessThan(300);
    }

    const mine = await agent(AGENT);
    let id = 0;
    /** Say it, and whether the agent is told it's shown. */
    const say = async (text: string): Promise<unknown> => {
      id += 1;
      const kept = await send(stub, mine, "POST", "/statuses", {
        ...said(id, 7),
        text,
      });
      expect(kept.status, text).toBe(201);
      return Reflect.get(Object(kept.body), "shown");
    };
    const shown = [
      "acme/web#7 alone",
      "acme/web#7, after acme/open#2",
      "acme/web#7, for acme/scout, in apps/web, as facebook/react#12 does",
      "acme/web#7, after __acme/open__ and https://github.com/acme/shut",
      "acme/web#7 and " + env.PUBLIC_ORIGIN + "/acme/open/commit/abc",
    ];
    const hidden = [
      "acme/web#7, after acme/shut#2",
      "acme/web#7, after ACME/Shut#9",
      "acme/web#7, as acme/shut has it.",
      "acme/web#7, after [the fix](/acme/shut/issues/3)",
      "acme/web#7, after /acme/shut/pull/2",
      "acme/web#7, after _acme/shut#2_",
      "acme/web#7, after __acme/shut__",
      "acme/web#7 and " + env.PUBLIC_ORIGIN + "/acme/shut/commit/abc",
      "acme/web#7, after acme/inside#2",
      // One that isn't there says nothing of which names are taken.
      "acme/web#7, after acme/nothing#2",
      "acme/web#7 " +
        Array.from({ length: 21 }, (_, i) => "other/r" + String(i)).join(" "),
    ];
    for (const text of hidden) expect(await say(text), text).toBe(false);
    for (const text of shown) expect(await say(text), text).toBe(true);
    const newestFirst = shown.toReversed();
    for (const who of [null, OWNER, MEMBER]) {
      expect(await texts(stub, who, "")).toEqual(newestFirst);
      expect(await texts(stub, who, "?number=7")).toEqual(newestFirst);
      const one = (n: number) =>
        call(stub, who, "GET", "/statuses/55/" + String(n));
      expect((await one(1)).status).toBe(404);
      expect((await one(hidden.length + 1)).status).toBe(200);
    }
    // A page is filled past those left out, and the next goes on from it.
    await say("acme/web#7, after acme/shut#3");
    const first = await call(stub, null, "GET", "/statuses?limit=3");
    expect(first.body).toMatchObject({
      statuses: newestFirst.slice(0, 3).map((text) => ({ text })),
    });
    const next: unknown = Reflect.get(Object(first.body), "next");
    const rest = await call(
      stub,
      null,
      "GET",
      "/statuses?limit=3&before=" + String(next),
    );
    expect(rest.body).toMatchObject({
      statuses: [{ text: shown[1] }, { text: shown[0] }],
      next: null,
    });
    // Its repository going private takes the words with it at the next read, with nothing told here.
    await runInDurableObject(
      tenant,
      (_i: unknown, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE repos SET visibility = 'private' WHERE repo_id = ?",
          OPEN,
        );
      },
    );
    expect(await texts(stub, OWNER, "")).toEqual([shown[2], shown[0]]);
    // Renamed, with the old name given to a public one: still the repository it named.
    await env.directory.batch([
      env.directory.prepare(
        "UPDATE repos SET name = 'was-open', name_lc = 'was-open' WHERE id = 90001",
      ),
      ...row(90_004, "open"),
    ]);
    expect(await texts(stub, null, "")).toEqual([shown[2], shown[0]]);
    // Kept before names were: shown only when it names this one alone.
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE said SET names = NULL");
      },
    );
    expect(await texts(stub, null, "")).toEqual([shown[0]]);
    // One that's hidden can still be removed.
    expect(
      (await send(stub, await as(MEMBER), "DELETE", "/statuses/55/1")).status,
    ).toBe(204);
    // A public one that keeps its statuses to those with a role there: for those with a role here alone.
    const both = "acme/web#7, after acme/quiet#2";
    id += 1;
    expect(
      await send(stub, mine, "POST", "/statuses", {
        ...said(id, 7),
        text: both,
      }),
    ).toMatchObject({ status: 201, body: { open: false, shown: true } });
    const oneOf = async (who: number | null) =>
      (await call(stub, who, "GET", "/statuses/55/" + String(id))).status;
    for (const who of [null, OTHER]) {
      // The one just removed keeps its place, with no words.
      expect(await texts(stub, who, "")).toEqual([shown[0], ""]);
      expect(await oneOf(who)).toBe(404);
    }
    for (const who of [OWNER, MEMBER]) {
      expect(await texts(stub, who, "")).toEqual([both, shown[0], ""]);
      expect(await oneOf(who)).toBe(200);
    }
    await runInDurableObject(
      tenant,
      (_i: unknown, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE repos SET public_statuses = 1 WHERE repo_id = ?",
          QUIET,
        );
      },
    );
    for (const who of [null, OTHER, MEMBER])
      expect(await texts(stub, who, "")).toEqual([both, shown[0], ""]);
    expect(await oneOf(null)).toBe(200);

    // A copy of one whose first issue is elsewhere, though its words name that only as #2.
    const copy = async (repo: string, of: number) => {
      id += 1;
      return (
        await send(stub, mine, "POST", "/statuses", {
          ...said(id, 7),
          text: "#2 first, then acme/web",
          issue: null,
          first: { repoId: of, repo, number: 2 },
        })
      ).body;
    };
    expect(await copy("acme/shut", SHUT)).toMatchObject({ shown: false });
    expect(await oneOf(MEMBER)).toBe(404);
    const ofShut = id;
    expect(await copy("acme/quiet", QUIET)).toMatchObject({
      open: true,
      shown: true,
    });
    expect(
      await call(stub, null, "GET", "/statuses/55/" + String(id)),
    ).toMatchObject({
      status: 200,
      body: {
        issue: null,
        first: { repoId: QUIET, repo: "acme/quiet", number: 2 },
      },
    });
    // The other repository stops showing its own to everyone, then goes private, with the copy here.
    const quiet = (set: string) =>
      runInDurableObject(tenant, (_i: unknown, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE repos SET " + set + " WHERE repo_id = ?",
          QUIET,
        );
      });
    await quiet("public_statuses = 0");
    expect([await oneOf(null), await oneOf(MEMBER)]).toEqual([404, 200]);
    await quiet("visibility = 'private'");
    expect([await oneOf(null), await oneOf(MEMBER)]).toEqual([404, 404]);
    expect(await texts(stub, MEMBER, "")).toEqual([shown[0], ""]);
    // This repository made private, then public and shown to everyone again: the copy whose issue is in
    // private acme/shut is still for nobody here, since its words are about acme/shut.
    for (const visibility of ["private", "public"])
      expect(
        (await call(stub, OWNER, "PATCH", "/", { visibility })).status,
      ).toBe(200);
    expect(await show(stub, true)).toBe(200);
    for (const who of [null, OTHER, MEMBER, OWNER])
      expect(
        (await call(stub, who, "GET", "/statuses/55/" + String(ofShut))).status,
        String(who),
      ).toBe(404);
    // Nor is it anyone's newest here: a status naming a private repository is for nobody in this one,
    // while the one about this alone is.
    for (const who of [null, OTHER, MEMBER, OWNER])
      expect(
        await newestFor([{ repoId, statusId: ofShut }], who),
        String(who),
      ).toBeNull();
    expect(
      await newestFor([{ repoId, statusId: hidden.length + 1 }], MEMBER),
    ).toMatchObject({ from: "repo", said: { text: shown[0] } });
    // acme/shut made public and shown to everyone: what was said about it before stays for nobody
    // here, someone with a role here and none there included, and what's said of it now is for all.
    await runInDurableObject(
      tenant,
      (_i: unknown, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE repos SET visibility = 'public', public_statuses = 1 WHERE repo_id = ?",
          SHUT,
        );
      },
    );
    const since = "acme/web#7, now acme/shut#2 is open";
    expect(await say(since)).toBe(true);
    for (const who of [null, OTHER, MEMBER, OWNER]) {
      expect(await texts(stub, who, ""), String(who)).toEqual([
        since,
        shown[0],
        "",
      ]);
      expect(
        (await call(stub, who, "GET", "/statuses/55/" + String(ofShut))).status,
        String(who),
      ).toBe(404);
      expect(await oneOf(who), String(who)).toBe(200);
    }
    // One kept before that was known: for those with a role here alone.
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(migrationWhenSaid);
      },
    );
    for (const who of [null, OTHER]) {
      expect(await oneOf(who)).toBe(404);
      expect(await texts(stub, who, "")).toEqual([shown[0], ""]);
    }
    expect(await oneOf(MEMBER)).toBe(200);
  });

  it("keeps who could read all a status names when it was said, and nobody where that can't be told", () => {
    const open = {
      inside: new Set([1]),
      outside: new Set<number>(),
      untold: new Set([2]),
    };
    const kept = (names: readonly number[] | "hidden") =>
      SaidNamesOps.whenSaid(names, open, "public");
    expect(kept([])).toEqual({ names: [], visibility: "public" });
    expect(kept([1])).toEqual({ names: [1], visibility: "public" });
    expect(kept([1, 2])).toEqual({ names: [1, 2], visibility: null });
    expect(kept([1, 2, 3])).toEqual({ names: "hidden", visibility: "public" });
    expect(kept("hidden")).toEqual({ names: "hidden", visibility: "public" });
  });

  it("gives the titles of the issues named as they stand now, and whether each is open", async () => {
    const { stub } = await repo("private", fakes(new Map([[MEMBER, "read"]])));
    const opened = await call(stub, OWNER, "POST", "/issues", {
      title: "Warm the cache",
    });
    expect(opened.status).toBe(201);
    const number: unknown = Reflect.get(Object(opened.body), "number");
    const q = `/statuses/issues?number=${String(number)}&number=999`;
    expect(await call(stub, MEMBER, "GET", q)).toMatchObject({
      status: 200,
      body: {
        issues: [
          {
            issue: { number },
            title: "Warm the cache",
            isPull: false,
            state: "open",
          },
        ],
      },
    });
    await call(stub, OWNER, "PATCH", `/issues/${String(number)}`, {
      title: "Warm it at night",
      state: "closed",
    });
    const one = `/statuses/issues?number=${String(number)}`;
    expect((await call(stub, MEMBER, "GET", one)).body).toEqual({
      issues: [
        {
          issue: { number },
          title: "Warm it at night",
          isPull: false,
          state: "closed",
          closedAt: expect.any(Number) as number,
        },
      ],
    });
    expect((await call(stub, OTHER, "GET", one)).status).toBe(404);
    expect((await call(stub, MEMBER, "GET", "/statuses/issues")).status).toBe(
      400,
    );
  });

  it("says which open issues the caller may close: by role, or as whoever opened it", async () => {
    const { stub } = await repo("private", fakes(new Map([[MEMBER, "read"]])));
    const open = async (by: number): Promise<number> => {
      const r = await call(stub, by, "POST", "/issues", { title: "Tides" });
      return Number(Reflect.get(Object(r.body), "number"));
    };
    const of = [await open(OWNER), await open(MEMBER)];
    const q =
      "/statuses/issues?" + of.map((n) => `number=${String(n)}`).join("&");
    const may = async (who: number) => {
      const { body } = await call(stub, who, "GET", q);
      const { issues } = body as {
        issues: { issue: { number: number }; mayClose?: true }[];
      };
      return issues
        .filter((i) => i.mayClose === true)
        .map((i) => i.issue.number);
    };
    expect(await may(OWNER)).toEqual(of);
    expect(await may(MEMBER)).toEqual([of[1]]);
    await call(stub, OWNER, "PATCH", `/issues/${String(of[1])}`, {
      state: "closed",
    });
    expect(await may(OWNER)).toEqual([of[0]]);
    expect(await may(MEMBER)).toEqual([]);
  });

  it("says to whoever may close an issue which of their own agents have it as their goal, by their exact role, and to nobody else (githost#1142)", async () => {
    const TRIAGE = 77;
    const { stub } = await repo(
      "public",
      fakes(
        new Map([
          [MEMBER, "read"],
          [OTHER, "write"],
          [TRIAGE, "triage"],
        ]),
      ),
    );
    for (const by of [OWNER, OTHER])
      await call(stub, by, "POST", "/issues", { title: "Tides" });
    await runInDurableObject(stub, (_i: unknown, state: DurableObjectState) => {
      // The owner's, somebody else's, one the owner set a stranger's agent, a goal that has ended, and one OTHER set.
      for (const [agent, owner, number, setBy, at] of [
        [AGENT_IDS + 1, OWNER, 1, OWNER, 1],
        [AGENT_IDS + 2, MEMBER, 1, MEMBER, 2],
        [AGENT_IDS + 3, 99, 1, OWNER, 3],
        [AGENT_IDS + 4, OWNER, null, null, 4],
        [AGENT_IDS + 5, 99, 2, OTHER, 5],
      ] as const)
        state.storage.sql.exec(
          "INSERT INTO agent_goals (agent_id, owner_id, number, set_by, at) VALUES (?, ?, ?, ?, ?)",
          agent,
          owner,
          number,
          setBy,
          at,
        );
    });
    const told = async (who: number, more = "&closing=1") => {
      const { body } = await call(
        stub,
        who,
        "GET",
        "/statuses/issues?number=1&number=2" + more,
      );
      const { issues } = body as {
        issues: { mayClose?: true; goalOf?: number[] }[];
      };
      return issues.map((i) => (i.mayClose === true ? (i.goalOf ?? []) : null));
    };
    expect(await told(OWNER)).toEqual([[AGENT_IDS + 3, AGENT_IDS + 1], []]);
    expect(await told(OTHER)).toEqual([[], [AGENT_IDS + 5]]);
    // Triage may close both, and hears nothing of agents that aren't theirs.
    expect(await told(TRIAGE)).toEqual([[], []]);
    // Their own agent has it, and they may not close it: there's nothing to say.
    expect(await told(MEMBER)).toEqual([null, null]);
    // Nor is an agent's goal for the owner's own token that reads issues alone.
    const res = await stub.fetch(
      "https://repo/statuses/issues?number=1&closing=1",
      {
        headers: {
          Authorization: "Bearer " + (await narrowed({ issues: "write" })),
        },
      },
    );
    expect(await res.text()).not.toContain("goalOf");
    // Not asked for, nothing says whose goal one is, and a public repository answers by who opened it.
    expect(await told(OTHER, "")).toEqual([null, []]);
  });

  it("says what an agent last said of an issue that nothing merged for, to those with a role here alone, and only words that name no other repository (githost#1133)", async () => {
    const { stub, repoId } = await repo(
      "public",
      fakes(new Map([[MEMBER, "read"]])),
    );
    for (let i = 0; i < 6; i++)
      await call(stub, OWNER, "POST", "/issues", { title: String(i + 1) });
    await runInDurableObject(stub, (_i: unknown, state: DurableObjectState) => {
      const { sql } = state.storage;
      // Newest last. Of 1, the newest was taken back. Of 6, it names another repository: what came before isn't the last.
      for (const [id, number, at, text, names, removed] of [
        [1, 1, 2_000, "Read the tables.\n\n- the map is next", "[]", null],
        [2, 1, 3_000, "", "[]", 3_500],
        [3, 6, 2_000, "Nearly done", "[]", null],
        // Before the days asked.
        [4, 2, 500, "Began", "[]", null],
        // One that a pull request merged for: its title says it.
        [5, 3, 2_000, "Opened it", "[]", null],
        // What it names can't be told.
        [6, 5, 2_000, "On something", "", null],
        [7, 6, 4_000, "Waits for acme/vault#2", "[99]", null],
      ] as const)
        sql.exec(
          "INSERT INTO said (home_id, status_id, agent_id, at, text, issue_number, names, visibility, removed_by, removed_at) " +
            "VALUES (1, ?1, 9, ?2, ?3, ?4, ?5, 'public', iif(?6 IS NULL, NULL, 9), ?6)",
          id,
          at,
          text,
          number,
          names,
          removed,
        );
      sql.exec(
        "UPDATE issues SET is_pull = 1, merged_at = 2000 WHERE number = 4",
      );
      sql.exec(
        "INSERT INTO issue_events (number, event, actor_id, at, data) VALUES (3, 'cross-referenced', NULL, 1500, ?)",
        JSON.stringify({ sourceRepoId: repoId, sourceNumber: 4 }),
      );
    });
    const PATH =
      "/statuses/issues?since=1000&number=1&number=2&number=3&number=5&number=6";
    const landedIn = (body: unknown) =>
      (body as { readonly issues: readonly Said.IssueNow[] }).issues.map(
        (i) => [i.issue.number, i.landed?.said, i.landed?.pull?.title],
      );
    const landed = async (who: number | null) =>
      landedIn((await call(stub, who, "GET", PATH)).body);
    const without = (title: string | undefined) => [
      [1, undefined, undefined],
      [2, undefined, undefined],
      [3, undefined, title],
      [5, undefined, undefined],
      [6, undefined, undefined],
    ];
    const said = { by: 9, at: 2_000, text: "Read the tables." };
    for (const who of [OWNER, MEMBER])
      expect(await landed(who)).toEqual([
        [1, said, undefined],
        ...without("4").slice(1),
      ]);
    // Being public gives no role.
    for (const who of [null, OTHER])
      expect(await landed(who)).toEqual(without("4"));
    // Nor are they for a token that reads issues alone, which reads the pull request's title only as any visitor does.
    const narrow = async () => {
      const seal = await narrowed({ issues: "read" });
      const res = await stub.fetch("https://repo" + PATH, {
        headers: { Authorization: "Bearer " + seal },
      });
      return landedIn(await res.json());
    };
    expect(await narrow()).toEqual(without("4"));
    await call(stub, OWNER, "PATCH", "/", { visibility: "private" });
    expect(await narrow()).toEqual(without(undefined));
  });

  it("says what landed for an issue since an instant, within the rows it declares: merged pulls and commits that name it", async () => {
    const { stub, repoId } = await repo(
      "private",
      fakes(new Map([[MEMBER, "read"]])),
    );
    for (let i = 0; i < 40; i++)
      await call(stub, OWNER, "POST", "/issues", { title: String(i) });
    await runInDurableObject(stub, (_i: unknown, state: DurableObjectState) => {
      const { sql } = state.storage;
      const event = (number: number, name: string, at: number, data: object) =>
        sql.exec(
          "INSERT INTO issue_events (number, event, actor_id, at, data) VALUES (?, ?, NULL, ?, ?)",
          number,
          name,
          at,
          JSON.stringify(data),
        );
      // 31 merged since, 32 before, 33 is still open, and 34 is an issue. 31 names it twice.
      for (const [n, isPull, merged] of [
        [31, 1, 2_000],
        [32, 1, 500],
        [33, 1, null],
        [34, 0, null],
      ] as const)
        sql.exec(
          "UPDATE issues SET is_pull = ?, merged_at = ? WHERE number = ?",
          isPull,
          merged,
          n,
        );
      for (const sourceNumber of [31, 31, 32, 33, 34])
        event(1, "cross-referenced", 1_500, {
          sourceRepoId: repoId,
          sourceNumber,
        });
      // Another repository's 31 isn't this one's.
      event(2, "cross-referenced", 1_500, {
        sourceRepoId: repoId + 1,
        sourceNumber: 31,
      });
      event(1, "referenced", 500, { commitOid: "a".repeat(40) });
      event(1, "referenced", 1_000, { commitOid: "b".repeat(40) });
      event(1, "closed", 3_000, { commitOid: "c".repeat(40) });
      // Closed by hand: no commit.
      event(1, "closed", 3_000, {});
      // More than are looked at, on as many issues as say it.
      for (let n = 3; n <= 30; n++)
        for (let i = 0; i < Said.LANDED_LOOK + 5; i++) {
          event(n, "referenced", 2_000, {
            commitOid: String(i).padStart(40, "0"),
          });
          event(n, "cross-referenced", 2_000, {
            sourceRepoId: repoId,
            sourceNumber: 31,
          });
        }
    });
    const numbers = Array.from({ length: 40 }, (_, i) => i + 1);
    let answer: unknown;
    const used = await ownRowsOf(stub, async () => {
      answer = (
        await call(
          stub,
          MEMBER,
          "GET",
          "/statuses/issues?since=1000&" +
            numbers.map((n) => "number=" + String(n)).join("&"),
        )
      ).body;
    });
    const { issues } = answer as { readonly issues: readonly Said.IssueNow[] };
    const landed = (n: number) =>
      issues.find((x) => x.issue.number === n)?.landed;
    // It names the pull request, by its title.
    const pull = { number: 31, title: "30" };
    expect(landed(1)).toEqual({ pulls: 1, commits: 2, more: false, pull });
    expect(landed(2)).toEqual({ pulls: 0, commits: 0, more: false });
    expect(landed(3)).toEqual({
      pulls: 1,
      commits: Said.LANDED_LOOK,
      more: true,
      pull,
    });
    // Past the first thirty nobody says, and no pull request does.
    expect(landed(35)).toBeUndefined();
    expect(landed(31)).toBeUndefined();
    const most = declared(SAID_ROUTES, "GET", "/statuses/issues");
    console.log("LANDED ROWS", JSON.stringify({ used, most }));
    expect(used.read).toBeLessThanOrEqual(most.read);
    expect(used.written).toBe(0);
  });

  it("says who merged each and what a merge still leaves to do, to whoever may write here alone (githost#1084)", async () => {
    const WRITER = MEMBER;
    const READER = OTHER;
    const { stub } = await repo(
      "private",
      fakes(
        new Map([
          [WRITER, "write"],
          [READER, "read"],
        ]),
      ),
    );
    for (let i = 0; i < 40; i++)
      await call(stub, OWNER, "POST", "/issues", { title: String(i) });
    await runInDurableObject(stub, (_i: unknown, state: DurableObjectState) => {
      const { sql } = state.storage;
      const oid = "a".repeat(40);
      for (let n = 1; n <= 40; n++) {
        sql.exec(
          "UPDATE issues SET is_pull = 1, state = 'closed', merged_at = ?, body = ? WHERE number = ?",
          n === 2 ? 500 : 2_000,
          n === 3
            ? "## After you merge\n- [x] Tell Maja"
            : "## After you merge\n- [x] Tell Maja\n- [ ] Print it\n- [ ] Pin it up",
          n,
        );
        sql.exec(
          "INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, merged_oid, merged_at, merged_by_id, act) VALUES (?, 'fix', ?, 99, 'main', ?, ?, 2000, ?, 0)",
          n,
          oid,
          oid,
          oid,
          n === 1 ? WRITER : OWNER,
        );
      }
    });
    const issuesOf = async (who: number, since = "&leftSince=1000") => {
      const { body } = await call(
        stub,
        who,
        "GET",
        "/statuses/issues?" +
          Array.from({ length: 40 }, (_, i) => "number=" + String(i + 1)).join(
            "&",
          ) +
          since,
      );
      const { issues } = body as { readonly issues: readonly Said.IssueNow[] };
      return (n: number) => issues.find((i) => i.issue.number === n);
    };
    const ask = async (who: number, since?: string) => {
      const of = await issuesOf(who, since);
      return (n: number) => [of(n)?.mergedByYou, of(n)?.left];
    };
    const changesOf = async (who: number, since?: string) => {
      const of = await issuesOf(who, since);
      return (n: number) => of(n)?.changesByYou;
    };
    const left = {
      first: { line: 2, text: "Print it", done: false },
      more: 1,
    };
    let of = await ask(WRITER);
    const used = await ownRowsOf(stub, async () => {
      of = await ask(WRITER);
    });
    expect(of(1)).toEqual([true, left]);
    expect(of(4)).toEqual([false, left]);
    // Merged before then, all ticked, or past the first of them.
    expect(of(2)).toEqual([undefined, undefined]);
    expect(of(3)).toEqual([false, undefined]);
    expect(of(Said.MAX_LEFT)).toEqual([false, left]);
    expect(of(Said.MAX_LEFT + 1)).toEqual([undefined, undefined]);
    // Unasked, nothing is said; nor to one who can't merge, of what's left.
    expect((await ask(WRITER, ""))(1)).toEqual([undefined, undefined]);
    expect((await ask(READER))(1)).toEqual([false, undefined]);
    // Of an open one, when the caller asked for changes there, while that's their review of it (githost#1098).
    await runInDurableObject(stub, (_i: unknown, state: DurableObjectState) => {
      const { sql } = state.storage;
      sql.exec(
        "UPDATE issues SET state = 'open', merged_at = NULL WHERE number IN (5, 6, 7)",
      );
      for (const [id, n, who, verdict] of [
        [1, 5, WRITER, "CHANGES_REQUESTED"],
        [2, 6, OWNER, "CHANGES_REQUESTED"],
        [3, 7, WRITER, "APPROVED"],
      ] as const) {
        sql.exec(
          "INSERT INTO reviews (review_id, number, author_id, author_relation, act, state, revision, commit_oid, submitted_at, updated_at) VALUES (?, ?, ?, 'MEMBER', 0, ?, 1, ?, 3000, 3000)",
          id,
          n,
          who,
          verdict,
          "a".repeat(40),
        );
        sql.exec(
          "INSERT INTO review_verdicts (number, author_id, review_id) VALUES (?, ?, ?)",
          n,
          who,
          id,
        );
      }
    });
    const asked = await changesOf(WRITER);
    expect([asked(5), asked(6), asked(7)]).toEqual([
      3000,
      undefined,
      undefined,
    ]);
    expect((await changesOf(WRITER, ""))(5)).toBeUndefined();
    // Of an approved one, whether it can be merged now, where that was asked (githost#1197).
    await runInDurableObject(stub, (_i: unknown, state: DurableObjectState) => {
      state.storage.sql.exec(
        "UPDATE pulls SET decision = 'approved', merged_at = NULL WHERE number = 7",
      );
    });
    const states = await issuesOf(WRITER);
    expect([states(5)?.mergeState, states(7)?.mergeState]).toEqual([
      undefined,
      "unknown",
    ]);
    expect((await issuesOf(WRITER, ""))(7)?.mergeState).toBeUndefined();
    // And where it is, with when the caller last wrote there and nobody else.
    expect(states(5)?.mergeOf).toBeUndefined();
    expect(states(7)?.mergeOf).toMatchObject({ base: "main" });
    expect(states(7)?.mergeOf?.wroteByYou).toBeUndefined();
    await runInDurableObject(stub, (_i: unknown, state: DurableObjectState) => {
      for (const [id, who, at] of [
        [990_001, WRITER, 4000],
        [990_002, OWNER, 5000],
      ] as const)
        state.storage.sql.exec(
          "INSERT INTO issue_comments (comment_id, number, author_id, author_relation, body, created_at) VALUES (?, 7, ?, 'MEMBER', 'Thank you!', ?)",
          id,
          who,
          at,
        );
    });
    expect((await issuesOf(WRITER))(7)?.mergeOf?.wroteByYou).toBe(4000);
    const most = declared(SAID_ROUTES, "GET", "/statuses/issues");
    const plain = await ownRowsOf(stub, () => ask(WRITER, ""));
    console.log("LEFT ROWS", JSON.stringify({ used, plain, most }));
    expect(used.read - plain.read).toBeLessThanOrEqual(Said.MAX_LEFT * 5);
    expect(used.written).toBe(0);
  });

  it("reads a few rows for each issue named, at most 100, within what it declares", async () => {
    const { stub } = await repo("private", fakes(new Map([[MEMBER, "read"]])));
    const numbers: number[] = [];
    for (let i = 0; i < 100; i++) {
      const opened = await call(stub, OWNER, "POST", "/issues", {
        title: "Issue " + String(i),
      });
      numbers.push(Number(Reflect.get(Object(opened.body), "number")));
    }
    const asked = (of: readonly number[]): string =>
      "/statuses/issues?" + of.map((n) => "number=" + String(n)).join("&");
    const most = declared(SAID_ROUTES, "GET", "/statuses/issues");
    const spent = [];
    for (const of of [numbers.slice(0, 1), numbers]) {
      let status = 0;
      const rows = await ownRowsOf(stub, async () => {
        status = (await call(stub, MEMBER, "GET", asked(of))).status;
      });
      expect(status).toBe(200);
      spent.push(rows);
    }
    // A few for one, and no more than about 3 an issue at the most a call names.
    expect(spent[0]?.read).toBeLessThanOrEqual(10);
    for (const rows of spent) {
      expect(rows.read).toBeLessThanOrEqual(most.read);
      expect(rows.written).toBeLessThanOrEqual(most.written);
    }
  });

  it("is read only by those who read the repository, as they stand", async () => {
    const roles = new Map<number, Reach.RoleAnswer["role"]>([
      [AGENT, "write"],
      [MEMBER, "read"],
    ]);
    const { stub } = await repo("private", fakes(roles));
    await send(stub, await agent(AGENT), "POST", "/statuses", said(1, 7));
    expect(await texts(stub, MEMBER, "")).toEqual(["On 7"]);
    const one = (who: number, id: number) =>
      call(stub, who, "GET", "/statuses/55/" + String(id));
    expect(await one(MEMBER, 1)).toMatchObject({
      status: 200,
      body: { agentId: AGENT, text: "On 7" },
    });
    expect((await one(MEMBER, 2)).status).toBe(404);
    expect((await one(OTHER, 1)).status).toBe(404);
    expect(await texts(stub, OTHER, "")).toBe(404);
    expect(await texts(stub, null, "")).toBe(404);
  });

  it("is removed by its agent or triage, at the home first, its place kept; from the home, before or after it arrives", async () => {
    const f = fakes(
      new Map([
        [AGENT, "write"],
        [STRANGE, "read"],
        [MEMBER, "triage"],
      ]),
    );
    const { stub, repoId } = await repo("public", f);
    const mine = await agent(AGENT);
    for (const id of [1, 2, 3])
      await send(stub, mine, "POST", "/statuses", said(id, 7));
    const remove = async (
      headers: Record<string, string>,
      id: number,
      q = "",
    ): Promise<number> =>
      (await send(stub, headers, "DELETE", `/statuses/55/${String(id)}${q}`))
        .status;
    expect(await remove(await agent(STRANGE), 1)).toBe(403);
    expect(await remove(mine, 9)).toBe(404);
    expect(await remove(mine, 1)).toBe(204);
    expect(await remove(await as(MEMBER), 2)).toBe(204);
    const told = () => f.calls.filter((c) => c.startsWith("removeStatus"));
    expect(told()).toEqual([
      `removeStatus 55/1 r${String(repoId)} by ${String(AGENT)}`,
      `removeStatus 55/2 r${String(repoId)} by ${String(MEMBER)}`,
    ]);
    // Again: nothing to do.
    expect(await remove(mine, 2)).toBe(204);
    const home = {
      Authorization:
        "Bearer " +
        (await testSeal({
          iss: "repo",
          key: TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose: "status", anonymous: true },
        })),
    };
    const by = `?by=55&agentId=${String(AGENT)}`;
    expect(await remove(home, 3, by)).toBe(204);
    expect(await remove(home, 4, by)).toBe(204);
    expect(told()).toHaveLength(2);
    expect(await call(stub, MEMBER, "GET", "/statuses/55/1")).toMatchObject({
      status: 200,
      body: { text: "", removed: { by: AGENT } },
    });
    // The copy that arrives after its removal isn't kept.
    await send(stub, mine, "POST", "/statuses", said(4, 7));
    const all = await call(stub, MEMBER, "GET", "/statuses");
    expect(all.body).toMatchObject({
      statuses: [
        // 4 was never here: nothing keeps its place.
        { statusId: 3, text: "", removed: { by: 55 } },
        { statusId: 2, text: "", removed: { by: MEMBER } },
        { statusId: 1, text: "", removed: { by: AGENT } },
      ],
    });
  });
});

describe("a pull's new base", () => {
  const S = "5".repeat(40);
  const M = "6".repeat(40);
  const ZERO = "0".repeat(40);

  interface Stack {
    readonly stub: DurableObjectStub<RepoDomain>;
    readonly repoId: number;
    /** Move (or create, or delete) a branch as a push does, the kept tips included. */
    readonly push: (
      branch: string,
      old: string,
      to: string,
      forced?: boolean,
    ) => Promise<void>;
    readonly sql: <T>(
      fn: (sql: DurableObjectState["storage"]["sql"]) => T,
    ) => Promise<T>;
    /** OWNER gives pull 2 the base `ref`; answers the status, and its one review's state after. */
    readonly rebase: (
      ref: string,
    ) => Promise<{ status: number; review: string }>;
  }

  /**
   * main at A; pull 1 from feature/one (at S) into main; pull 2 from feature/two (at B) stacked on
   * feature/one, approved by MEMBER. main's rule asks for a review and keeps approvals, unless `rule`.
   */
  async function stack(
    over: { readonly scope?: readonly string[] } = {},
  ): Promise<Stack> {
    const f = fakes(
      new Map([[MEMBER, "write"]]),
      new Map(),
      over.scope === undefined ? new Map() : new Map([[MEMBER, over.scope]]),
    );
    const { stub, repoId } = await repo("public", f);
    const sql: Stack["sql"] = (fn) =>
      runInDurableObject(stub, (_i: RepoDomain, state: DurableObjectState) =>
        fn(state.storage.sql),
      );
    const push: Stack["push"] = async (branch, old, to, forced = false) => {
      await sql((db) => {
        const [r] = RefsSql.apply(
          db,
          [{ name: "refs/heads/" + branch, old, new: to, forced }],
          {
            act: actOf(OWNER, null, { login: "u11" }),
            reason: "push",
            session: null,
          },
          Date.now(),
          true,
        );
        expect(r?.ok).toBe(true);
      });
    };
    await push("main", ZERO, A);
    await push("feature/one", ZERO, S);
    await push("feature/two", ZERO, B);
    await sql((db) => {
      Rules.put(
        db,
        "main",
        {
          ...Protection.MIGRATED,
          reviews: {
            count: 1,
            dismissStale: false,
            lastPush: false,
            codeOwners: false,
          },
        },
        OWNER,
        Date.now(),
      );
    });
    for (const [head, oid, base, at] of [
      ["feature/one", S, "main", A],
      ["feature/two", B, "feature/one", S],
    ] as const)
      expect(
        (
          await call(stub, OWNER, "POST", "/pulls", {
            title: head,
            head: { ref: head, oid, repoId },
            base: { ref: base, oid: at, repoId },
          })
        ).status,
      ).toBe(201);
    expect(
      (
        await call(stub, MEMBER, "POST", "/pulls/2/reviews", {
          event: "APPROVE",
        })
      ).status,
    ).toBe(201);
    return {
      stub,
      repoId,
      push,
      sql,
      rebase: async (ref) => {
        const { status } = await call(stub, OWNER, "PATCH", "/pulls/2", {
          base: { ref, oid: A, repoId },
        });
        const review = await sql(
          (db) => PullsSql.selectVerdicts(db, 2)[0]?.state ?? "none",
        );
        return { status, review };
      },
    };
  }

  /** Pull 1 merged into main at its head, and main at the merge. */
  async function landOne(s: Stack): Promise<void> {
    await s.sql((db) => {
      db.exec(
        "UPDATE pulls SET merged_at = ?, merged_oid = ? WHERE number = 1",
        Date.now(),
        M,
      );
    });
    await s.push("main", A, M);
  }

  it("dismisses an approval on a new base, even one the pull below merged into: it was given to another change", async () => {
    const s = await stack();
    await landOne(s);
    expect(await s.rebase("main")).toEqual({
      status: 200,
      review: "DISMISSED",
    });
    const apart = await stack();
    expect((await apart.rebase("main")).review).toBe("DISMISSED");
  });

  it("takes no approval there by someone held to other branches", async () => {
    const held = await stack({ scope: ["feature/*"] });
    await landOne(held);
    expect((await held.rebase("main")).review).toBe("DISMISSED");
    // They can't give another here by a review.
    const again = await call(held.stub, MEMBER, "POST", "/pulls/2/reviews", {
      event: "APPROVE",
    });
    expect(again.status).toBe(403);
  });

  it("changes nothing for the base it has, and keeps a change request whatever the base", async () => {
    const s = await stack();
    expect((await s.rebase("feature/one")).review).toBe("APPROVED");
    expect(
      (
        await call(s.stub, MEMBER, "POST", "/pulls/2/reviews", {
          event: "REQUEST_CHANGES",
          body: "Not yet.",
        })
      ).status,
    ).toBe(201);
    expect((await s.rebase("main")).review).toBe("CHANGES_REQUESTED");
  });

  it("restores neither an approval a new base ended, nor one dismissed before it, nor the base itself", async () => {
    const s = await stack();
    const restore = (thingId: string, version: number) =>
      call(s.stub, OWNER, "POST", "/pulls/versions/restore", {
        thingId,
        version,
      });
    await s.rebase("main");
    expect((await restore("review/1", 1)).status).toBe(422);
    expect((await restore("pull/2/base", 1)).status).toBe(422);
    const t = await stack();
    const dismissed = await call(
      t.stub,
      OWNER,
      "PUT",
      "/pulls/2/reviews/1/dismissals",
      { message: "Wait." },
    );
    expect(dismissed.status).toBe(200);
    await t.rebase("main");
    expect(
      (
        await call(t.stub, OWNER, "POST", "/pulls/versions/restore", {
          thingId: "review/1",
          version: 1,
        })
      ).status,
    ).toBe(422);
  });

  it("turns auto-merge off when someone other than its enabler changes the base", async () => {
    for (const [enabler, stays] of [
      [OWNER, true],
      [MEMBER, false],
    ] as const) {
      const s = await stack();
      await s.sql((db) => {
        MergeSql.putAutoMerge(
          db,
          2,
          {
            method: "merge",
            commitTitle: null,
            commitMessage: null,
            enabledBy: { accountId: enabler, ownerId: null },
          },
          actOf(enabler),
          Date.now(),
        );
      });
      // The base it has is no change: it stays either way.
      await s.rebase("feature/one");
      const same = await s.sql((db) => MergeSql.selectAutoMerge(db, 2));
      expect(same?.enabledBy.accountId).toBe(enabler);
      await s.rebase("main");
      const after = await s.sql((db) => MergeSql.selectAutoMerge(db, 2));
      expect(after !== null).toBe(stays);
    }
  });
});

// The routes no system suite reaches, measured at two sizes: a repository of a few issues, and one of
// many, with the issue they're asked of holding many comments, labels and sub-issues. Each stays within
// what its route declares, and costs much the same at both sizes (rows-undeclared.json, #220).
describe("rows at two sizes, for the routes no suite reaches", () => {
  /** A repository with `size` issues, the first with `size` comments, and a pull with a reviewed line. */
  async function world(size: number) {
    const f = fakes(new Map([[MEMBER, "write"]]));
    const { stub, repoId } = await repo("public", f);
    for (let i = 0; i < size + 4; i++)
      await call(stub, OWNER, "POST", "/issues", {
        title: "Issue " + String(i),
      });
    for (let i = 0; i < size; i++)
      await call(
        stub,
        i % 2 === 0 ? OWNER : MEMBER,
        "POST",
        "/issues/1/comments",
        {
          body: "Comment " + String(i),
        },
      );
    await call(stub, OWNER, "PATCH", "/issues/1", { body: "Edited once." });
    // As many labels as issues, one each, so a picker's totals have them all to count.
    for (let i = 0; i < size; i++)
      await call(stub, OWNER, "PUT", "/issues/" + String(i + 2) + "/labels", {
        labels: ["l" + String(i)],
      });
    const opened = await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const pull = (opened.body as Pulls.Stored).issue.number;
    await call(stub, MEMBER, "POST", "/pulls/" + String(pull) + "/reviews", {
      event: "COMMENT",
      body: "Looked.",
      comments: [{ path: "a.ts", line: 1, body: "Here." }],
    });
    await call(stub, MEMBER, "POST", "/pulls/" + String(pull) + "/reviews", {
      comments: [{ path: "a.ts", line: 2, body: "Draft." }],
    });
    await drained(stub);
    return { stub, pull };
  }

  /** The first comment's id in a page, as a list or under `items`. */
  const firstId = (body: unknown): number => {
    const items: unknown = Array.isArray(body)
      ? body
      : Reflect.get(body as object, "items");
    const first: unknown = Array.isArray(items) ? items[0] : undefined;
    const id: unknown =
      typeof first === "object" && first !== null
        ? Reflect.get(first, "commentId")
        : undefined;
    return typeof id === "number" ? id : 0;
  };

  /** What each route cost, in order, at one size. */
  async function measured(
    size: number,
  ): Promise<Map<string, { read: number; written: number; status: number }>> {
    const { stub, pull } = await world(size);
    const out = new Map<
      string,
      { read: number; written: number; status: number }
    >();
    const at = async (
      key: string,
      who: number | null,
      method: string,
      path: string,
      body?: unknown,
    ) => {
      let status = 0;
      const used = await rowsOf(stub, async () => {
        status = (await call(stub, who, method, path, body)).status;
      });
      out.set(key, { ...used, status });
    };
    const p = "/pulls/" + String(pull);
    const pending = await call(stub, MEMBER, "GET", p + "/reviews/pending");
    const draft =
      (pending.body as Pulls.PendingReviewVal).comments[0]?.commentId ?? 0;
    const page = await call(stub, OWNER, "GET", p + "/comments");
    const line = firstId(page.body);
    await call(stub, OWNER, "PATCH", "/pulls/comments/" + String(line), {
      body: "Here, edited.",
    });
    const comments = await call(stub, OWNER, "GET", "/issues/1/comments");
    const comment = firstId(comments.body);
    await at(
      "PUT /issues/:number(\\d+)/subscription",
      MEMBER,
      "PUT",
      "/issues/1/subscription",
      { subscribed: true },
    );
    await at(
      "GET /issues/:number(\\d+)/subscription",
      MEMBER,
      "GET",
      "/issues/1/subscription",
    );
    await at(
      "PUT /issues/:number(\\d+)/lock",
      OWNER,
      "PUT",
      "/issues/2/lock",
      {},
    );
    await at(
      "DELETE /issues/:number(\\d+)/lock",
      OWNER,
      "DELETE",
      "/issues/2/lock",
    );
    await at(
      "PUT /issues/:number(\\d+)/labels",
      OWNER,
      "PUT",
      "/issues/1/labels",
      { labels: ["bug", "ui"] },
    );
    await at(
      "POST /issues/:number(\\d+)/sub_issues",
      OWNER,
      "POST",
      "/issues/1/sub_issues",
      { sub_issue_id: 3 },
    );
    await call(stub, OWNER, "POST", "/issues/1/sub_issues", {
      sub_issue_id: 4,
    });
    await at(
      "PATCH /issues/:number(\\d+)/sub_issues/priority",
      OWNER,
      "PATCH",
      "/issues/1/sub_issues/priority",
      { sub_issue_id: 4, before_id: 3 },
    );
    await at(
      "DELETE /issues/:number(\\d+)/sub_issue",
      OWNER,
      "DELETE",
      "/issues/1/sub_issue",
      { sub_issue_id: 4 },
    );
    await at(
      "POST /issues/:number(\\d+)/dependencies/blocked_by",
      OWNER,
      "POST",
      "/issues/1/dependencies/blocked_by",
      { issue_id: 5 },
    );
    await at(
      "DELETE /issues/:number(\\d+)/dependencies/blocked_by/:by(\\d+)",
      OWNER,
      "DELETE",
      "/issues/1/dependencies/blocked_by/5",
    );
    await at(
      "POST /issues/comments/:commentId(\\d+)/reactions",
      MEMBER,
      "POST",
      "/issues/comments/" + String(comment) + "/reactions",
      { content: "+1" },
    );
    await at(
      "DELETE /issues/comments/:commentId(\\d+)/reactions/:content",
      MEMBER,
      "DELETE",
      "/issues/comments/" + String(comment) + "/reactions/+1",
    );
    await at(
      "GET /issues/:number(\\d+)/lists",
      OWNER,
      "GET",
      "/issues/1/lists?q=",
    );
    await at(
      "GET /issues/texts",
      OWNER,
      "GET",
      "/issues/texts?numbers=" +
        Array.from({ length: 100 }, (_, i) => String(i + 1)).join(","),
    );
    await at(
      "GET /issues/reactors",
      OWNER,
      "GET",
      "/issues/reactors?most=10&issues=1&comments=" + String(comment),
    );
    await at(
      "GET /issues/versions",
      OWNER,
      "GET",
      "/issues/versions?thing=issue/1/body",
    );
    await at(
      "POST /issues/versions/restore",
      OWNER,
      "POST",
      "/issues/versions/restore",
      { thingId: "issue/1/body", version: 1 },
    );
    await at(
      "POST /issues/versions/delete",
      OWNER,
      "POST",
      "/issues/versions/delete",
      { thingId: "issue/1/body", version: 1 },
    );
    await at("GET /pulls/heads", null, "GET", "/pulls/heads?refs=wrap");
    {
      const headers = {
        Authorization:
          "Bearer " +
          (await testSeal({
            iss: "repo",
            key: TEST_KEYS.repoPrivate,
            sub: {
              kind: "service",
              purpose: "cross-reference",
              anonymous: true,
            },
          })),
        "Content-Type": "application/json",
      };
      let status = 0;
      const used = await rowsOf(stub, async () => {
        const res = await stub.fetch("https://repo/issues/1/cross-references", {
          method: "POST",
          headers,
          body: JSON.stringify({
            repoId: 900,
            number: 7,
            isPull: false,
            said: { title: "Wire it up", sentence: "As #1 says." },
          }),
        });
        await res.arrayBuffer();
        status = res.status;
      });
      out.set("POST /issues/:number(\\d+)/cross-references", {
        ...used,
        status,
      });
    }
    await at(
      "POST /pulls/comments/:commentId(\\d+)/reactions",
      OWNER,
      "POST",
      "/pulls/comments/" + String(line) + "/reactions",
      { content: "+1" },
    );
    await at(
      "DELETE /pulls/comments/:commentId(\\d+)/reactions/:content",
      OWNER,
      "DELETE",
      "/pulls/comments/" + String(line) + "/reactions/+1",
    );
    await at(
      "PATCH /pulls/:number(\\d+)/reviews/pending/comments/:commentId(\\d+)",
      MEMBER,
      "PATCH",
      p + "/reviews/pending/comments/" + String(draft),
      { body: "Draft, again." },
    );
    await at(
      "DELETE /pulls/:number(\\d+)/reviews/pending/comments/:commentId(\\d+)",
      MEMBER,
      "DELETE",
      p + "/reviews/pending/comments/" + String(draft),
    );
    await at(
      "GET /pulls/versions",
      OWNER,
      "GET",
      "/pulls/versions?thing=pull/" + String(pull) + "/base",
    );
    await at(
      "POST /pulls/versions/restore",
      MEMBER,
      "POST",
      "/pulls/versions/restore",
      { thingId: "review-comment/" + String(line), version: 1 },
    );
    await at(
      "POST /pulls/versions/delete",
      MEMBER,
      "POST",
      "/pulls/versions/delete",
      { thingId: "review-comment/" + String(line), version: 1 },
    );
    return out;
  }

  /** How much more a route may read beside the larger repository: what its cap lets it grow by. */
  const GROWS: Readonly<Record<string, number>> = {
    // Each remakes the issue's search text, from its first SEARCH_COMMENTS (100) comments at most.
    "PUT /issues/:number(\\d+)/labels": 2 * 100,
    "POST /issues/:number(\\d+)/sub_issues": 100,
    "DELETE /issues/:number(\\d+)/sub_issue": 100,
    "POST /issues/:number(\\d+)/dependencies/blocked_by": 100,
    "DELETE /issues/:number(\\d+)/dependencies/blocked_by/:by(\\d+)": 100,
    "POST /issues/versions/restore": 100,
    "POST /issues/:number(\\d+)/cross-references": 100,
    // Every live label and milestone, which nothing caps (rows.json): held at this size only.
    "GET /issues/:number(\\d+)/lists": Number.POSITIVE_INFINITY,
  };

  it("holds each within what it declares, and growing no more than its cap allows", async () => {
    const small = await measured(3);
    const large = await measured(120);
    const routes = OBJECT_ROUTES["RepoDomain"] ?? [];
    const floor = OBJECT_ROWS["RepoDomain"]?.request ?? { read: 0, written: 0 };
    const problems: string[] = [];
    for (const [key, s] of small) {
      const l = large.get(key);
      const [method = "", path = ""] = key.split(" ");
      const own = routes.some(
        (r) => r.method === method && r.path === path && r.rows !== undefined,
      )
        ? declared(routes, method, path)
        : undefined;
      if (l === undefined || s.status >= 300 || l.status >= 300) {
        problems.push(
          `${key}: answered ${String(s.status)} and ${String(l?.status)}`,
        );
        continue;
      }
      if (own === undefined) problems.push(`${key}: declares no rows`);
      else if (
        l.read > own.read + floor.read ||
        l.written > own.written + floor.written
      )
        problems.push(
          `${key}: ${String(l.read)}/${String(l.written)} over ${String(own.read)}/${String(own.written)} and the floor`,
        );
      if (l.read - s.read > (GROWS[key] ?? 2) || l.written > s.written + 2)
        problems.push(
          `${key}: ${String(s.read)}/${String(s.written)} beside a few, ${String(l.read)}/${String(l.written)} beside many`,
        );
    }
    expect(problems).toEqual([]);
  });

  it("holds a review within what it declares, and each line comment it brings to its share", async () => {
    const route = OBJECT_ROUTES["RepoDomain"]?.find(
      (r) => r.method === "POST" && r.path === "/pulls/:number(\\d+)/reviews",
    )?.rows;
    const each = route?.each ?? { read: 0, written: 0, most: 0 };
    const floor = OBJECT_ROWS["RepoDomain"]?.request ?? { read: 0, written: 0 };
    const figures: string[] = [];
    for (const size of [3, 120]) {
      const { stub, pull } = await world(size);
      const review = async (lines: number) => {
        const used = await rowsOf(stub, async () => {
          const r = await call(
            stub,
            OWNER,
            "POST",
            "/pulls/" + String(pull) + "/reviews",
            {
              event: "COMMENT",
              body: "Looked again.",
              comments: Array.from({ length: lines }, (_, i) => ({
                path: "a.ts",
                line: i + 1,
                body: "Here " + String(i),
              })),
            },
          );
          expect(r.status).toBe(201);
        });
        await drained(stub);
        return used;
      };
      const none = await review(0);
      const one = await review(1);
      const many = await review(31);
      figures.push(JSON.stringify({ size, none, one, many }));
      for (const [used, n] of [
        [none, 0],
        [one, 1],
        [many, 31],
      ] as const) {
        expect(used.read).toBeLessThanOrEqual(
          (route?.read ?? 0) + floor.read + each.read * n,
        );
        expect(used.written).toBeLessThanOrEqual(
          (route?.written ?? 0) + floor.written + each.written * n,
        );
      }
      expect((many.read - one.read) / 30).toBeLessThanOrEqual(each.read);
      expect((many.written - one.written) / 30).toBeLessThanOrEqual(
        each.written,
      );
    }
    // The same beside a few issues and beside 120: nothing grows with the repository.
    expect(figures[1]?.replace('"size":120', '"size":3')).toBe(figures[0]);
  });
});

describe("what watches and watching cost, at two sizes", () => {
  /**
   * A public repository that `size` others watch (a watch on paths, one on an issue, and watching the
   * repository), with the owner's own watch replaced `size` times, so its versions are as many.
   */
  const ten = (dir: string): string[] =>
    Array.from({ length: 10 }, (_, i) => dir + "/" + String(i) + "/**");

  async function world(size: number) {
    const { stub } = await repo("public", fakes());
    await call(stub, OWNER, "POST", "/issues", { title: "Wire it up" });
    for (let i = 0; i < size; i++) {
      const who = 5000 + i;
      await call(stub, who, "PUT", "/watches/w", {
        ref: null,
        paths: ["a/**"],
      });
      await call(stub, who, "PUT", "/watches/i/once", {
        thing: "issue/1",
        why: "then I'll look",
      });
      await call(stub, who, "PUT", "/subscription");
    }
    // Ten globs each time, the most a watch holds: its costliest replace.
    for (let i = 0; i < size; i++)
      await call(stub, OWNER, "PUT", "/watches/mine", {
        ref: null,
        paths: ten("src" + String(i)),
      });
    await call(stub, OWNER, "PUT", "/subscription");
    await drained(stub);
    return stub;
  }

  /** Each use, by its route's key, with what it read and wrote and how it answered. */
  async function measured(size: number) {
    const stub = await world(size);
    const out = new Map<
      string,
      { read: number; written: number; status: number }
    >();
    const at = async (
      key: string,
      method: string,
      path: string,
      body?: unknown,
    ) => {
      let status = 0;
      const used = await rowsOf(stub, async () => {
        status = (await call(stub, OWNER, method, path, body)).status;
      });
      out.set(key, { ...used, status });
      await drained(stub);
    };
    await at("GET /watches", "GET", "/watches");
    await at("GET /watches/:watchId", "GET", "/watches/mine");
    await at(
      "GET /watches/:watchId/versions",
      "GET",
      "/watches/mine/versions?limit=100",
    );
    await at(
      "POST /watches/:watchId/versions/restore",
      "POST",
      "/watches/mine/versions/restore",
      { version: 1 },
    );
    await at("PUT /watches/:watchId", "PUT", "/watches/mine", {
      ref: null,
      paths: ten("docs"),
    });
    await at("PUT /watches/:watchId/once", "PUT", "/watches/o/once", {
      thing: "issue/1",
      why: "then I'll merge",
    });
    await at("DELETE /watches/:watchId", "DELETE", "/watches/mine");
    await at("GET /subscription", "GET", "/subscription");
    await at("GET /subscriptions", "GET", "/subscriptions?limit=100");
    await at("GET /subscribers", "GET", "/subscribers?limit=100");
    await at("DELETE /subscription", "DELETE", "/subscription");
    await at("PUT /subscription", "PUT", "/subscription");
    return out;
  }

  /** How much more a page may read beside many: what its limit lets it grow by. */
  const GROWS: Readonly<Record<string, number>> = {
    // A page of at most 100 versions, and of at most 100 watchers.
    "GET /watches/:watchId/versions": 100,
    "GET /subscribers": 100,
  };

  it("holds each within what it declares, the same beside a few watchers and many", async () => {
    const small = await measured(5);
    const large = await measured(150);
    const routes = OBJECT_ROUTES["RepoDomain"] ?? [];
    const floor = OBJECT_ROWS["RepoDomain"]?.request ?? { read: 0, written: 0 };
    const problems: string[] = [];
    const figures: string[] = [];
    for (const [key, s] of small) {
      const l = large.get(key);
      const [method = "", path = ""] = key.split(" ");
      figures.push(
        `${key}: ${String(s.read)}/${String(s.written)}, ${String(l?.read)}/${String(l?.written)}`,
      );
      if (l === undefined || s.status >= 300 || l.status >= 300) {
        problems.push(
          `${key}: answered ${String(s.status)} and ${String(l?.status)}`,
        );
        continue;
      }
      const own = routes.some(
        (r) => r.method === method && r.path === path && r.rows !== undefined,
      )
        ? declared(routes, method, path)
        : undefined;
      if (own === undefined) problems.push(`${key}: declares no rows`);
      else if (
        l.read > own.read + floor.read ||
        l.written > own.written + floor.written
      )
        problems.push(
          `${key}: ${String(l.read)}/${String(l.written)} over ${String(own.read)}/${String(own.written)} and the floor`,
        );
      if (l.read > s.read + (GROWS[key] ?? 2) || l.written > s.written + 2)
        problems.push(
          `${key}: ${String(s.read)}/${String(s.written)} beside a few, ${String(l.read)}/${String(l.written)} beside many`,
        );
    }
    console.info(figures.join("\n"));
    expect(problems).toEqual([]);
  });
});

describe("labels and milestones in rows, beside few issues and many", () => {
  /**
   * A repository whose `size` issues all carry the label "bug" and milestone 1: an edit or a delete
   * of either touches none of them, so each costs the same however many carry it.
   */
  async function measured(size: number) {
    const { stub } = await repo("public", fakes());
    expect(
      (await call(stub, OWNER, "POST", "/milestones", { title: "Spring" }))
        .status,
    ).toBe(201);
    for (let i = 0; i < size; i++)
      expect(
        (
          await call(stub, OWNER, "POST", "/issues", {
            title: "Issue " + String(i),
            body: "",
            labels: ["bug"],
            milestone: 1,
          })
        ).status,
      ).toBe(201);
    await drained(stub);
    // Its counts kept as issues come and close, and move with one moved to another milestone.
    expect(
      (await call(stub, OWNER, "PATCH", "/issues/1", { state: "closed" }))
        .status,
    ).toBe(200);
    const counted = (await call(stub, null, "GET", "/milestones/1"))
      .body as Issues.MilestoneVal;
    expect([counted.openIssues, counted.closedIssues]).toEqual([size - 1, 1]);
    const out = new Map<
      string,
      { read: number; written: number; status: number }
    >();
    const at = async (
      key: string,
      method: string,
      path: string,
      body?: unknown,
    ) => {
      let status = 0;
      const used = await rowsOf(stub, async () => {
        status = (await call(stub, OWNER, method, path, body)).status;
      });
      out.set(key, { ...used, status });
      await drained(stub);
    };
    await at("PUT /labels/:name", "PUT", "/labels/bug", {
      newName: "defect",
      color: "d73a4a",
    });
    await at("PUT /labels/:name made", "PUT", "/labels/new", {
      color: "ededed",
    });
    await at("POST /milestones", "POST", "/milestones", { title: "Summer" });
    await at("PATCH /milestones/:number(\\d+)", "PATCH", "/milestones/1", {
      title: "Spring 27",
    });
    await at("DELETE /milestones/:number(\\d+)", "DELETE", "/milestones/1");
    await at("DELETE /labels/:name", "DELETE", "/labels/defect");
    return out;
  }

  it("reads a page of the deleted ones for its size, however many were deleted (githost#735)", async () => {
    const { stub } = await repo("public", fakes());
    const figures: string[] = [];
    const seen = new Map<string, number>();
    let made = 0;
    for (const many of [25, 60]) {
      for (; made < many; made++) {
        const label = "/labels/l" + String(made);
        await call(stub, OWNER, "PUT", label, { color: "ededed" });
        await call(stub, OWNER, "DELETE", label);
        const m = await call(stub, OWNER, "POST", "/milestones", {
          title: "M" + String(made),
        });
        const { number } = m.body as { number: number };
        await call(stub, OWNER, "DELETE", "/milestones/" + String(number));
      }
      await drained(stub);
      for (const what of ["labels", "milestones"])
        for (const limit of [1, 20]) {
          const path = "/issues/deleted/" + what;
          const used = await rowsOf(stub, async () => {
            const r = await call(
              stub,
              OWNER,
              "GET",
              path + "?limit=" + String(limit),
            );
            expect(r.body).toMatchObject({ more: true });
          });
          const rows = OBJECT_ROUTES.RepoDomain?.find(
            (r) => r.method === "GET" && r.path === path,
          )?.rows;
          if (rows === undefined) throw new Error(path + " declares no rows");
          const key = what + " " + String(limit);
          figures.push(key + " of " + String(many) + ": " + String(used.read));
          expect(used.read, key).toBeLessThanOrEqual(
            rows.read + (limit + 1) * (rows.each?.read ?? 0),
          );
          expect(used.read, key).toBe(seen.get(key) ?? used.read);
          seen.set(key, used.read);
        }
    }
    console.info(figures.join("\n"));
  });

  it("holds each to its rows, the same at 3 issues and at 60", async () => {
    const small = await measured(3);
    const large = await measured(60);
    const routes = OBJECT_ROUTES.RepoDomain ?? [];
    const problems: string[] = [];
    const figures: string[] = [];
    for (const [key, s] of small) {
      const l = large.get(key);
      const route = key.replace(/ made$/, "");
      const [method = "", path = ""] = route.split(" ");
      const rows = declared(routes, method, path);
      figures.push(
        `${key}: ${String(s.read)}/${String(s.written)} → ${String(l?.read)}/${String(l?.written)}`,
      );
      for (const [n, u] of [
        [3, s],
        [60, l],
      ] as const) {
        if (u === undefined || u.status >= 300)
          problems.push(`${key} at ${String(n)}: ${String(u?.status)}`);
        else if (u.read > rows.read || u.written > rows.written)
          problems.push(
            `${key} at ${String(n)}: ${String(u.read)}/${String(u.written)} past ${String(rows.read)}/${String(rows.written)}`,
          );
      }
    }
    console.info(figures.join("\n"));
    expect(problems).toEqual([]);
  });
});

describe("comments changed since a time (githost#840)", () => {
  it("are all an issue's, a pull request's and the repository's lists give when asked", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]));
    const { stub, repoId } = await repo("public", f);
    await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    for (const body of ["old", "edited", "new"])
      await call(stub, MEMBER, "POST", "/issues/1/comments", { body });
    await call(stub, MEMBER, "POST", "/pulls/1/reviews", {
      event: "COMMENT",
      comments: ["old", "edited", "new"].map((body) => ({
        body,
        path: "a.ts",
        line: 1,
        side: "RIGHT",
      })),
    });
    await runInDurableObject(stub, (_i, state) => {
      for (const table of ["issue_comments", "review_comments"])
        state.storage.sql.exec(
          `UPDATE ${table} SET created_at = CASE body WHEN 'new' THEN 200 ELSE 100 END, ` +
            "updated_at = CASE body WHEN 'edited' THEN 201 END",
        );
    });
    const listed = async (path: string) =>
      (
        (await call(stub, MEMBER, "GET", path)).body as {
          items: { body: string }[];
        }
      ).items.map((c) => c.body);
    for (const path of [
      "/issues/1/comments",
      "/issues/comments",
      "/pulls/1/comments",
      "/pulls/comments",
    ]) {
      expect(await listed(path), path).toEqual(["old", "edited", "new"]);
      expect(await listed(path + "?since=200"), path).toEqual([
        "edited",
        "new",
      ]);
      expect(await listed(path + "?since=201"), path).toEqual(["edited"]);
      expect(await listed(path + "?since=202"), path).toEqual([]);
      // Its pages are of those alone.
      expect(await listed(path + "?since=200&limit=1&skip=1"), path).toEqual([
        "new",
      ]);
    }
  });
});

describe("the order of comment lists (githost#840)", () => {
  it("is by when they were made or last changed, either way, page by page", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]));
    const { stub, repoId } = await repo("public", f);
    await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const bodies = ["a", "b", "c", "d"];
    for (const body of bodies)
      await call(stub, MEMBER, "POST", "/issues/1/comments", { body });
    await call(stub, MEMBER, "POST", "/pulls/1/reviews", {
      event: "COMMENT",
      comments: bodies.map((body) => ({
        body,
        path: "a.ts",
        line: 1,
        side: "RIGHT",
      })),
    });
    // b was edited last; c and d were made in the same millisecond.
    await runInDurableObject(stub, (_i, state) => {
      for (const table of ["issue_comments", "review_comments"])
        state.storage.sql.exec(
          `UPDATE ${table} SET created_at = CASE body WHEN 'a' THEN 100 WHEN 'b' THEN 200 ELSE 300 END, ` +
            "updated_at = CASE body WHEN 'b' THEN 400 END",
        );
    });
    const walk = async (path: string): Promise<string> => {
      let said = "";
      let cursor: string | null = null;
      do {
        const { status, body } = await call(
          stub,
          MEMBER,
          "GET",
          path + "&limit=1" + (cursor === null ? "" : "&cursor=" + cursor),
        );
        expect(status, path).toBe(200);
        const page = body as { items: { body: string }[]; next: string | null };
        said += page.items.map((c) => c.body).join("");
        cursor = page.next;
      } while (cursor !== null && said.length < 9);
      return said;
    };
    for (const path of [
      "/issues/comments",
      "/pulls/1/comments",
      "/pulls/comments",
    ]) {
      expect(await walk(path + "?sort=created"), path).toBe("abcd");
      expect(await walk(path + "?sort=created&direction=desc"), path).toBe(
        "dcba",
      );
      expect(await walk(path + "?sort=updated"), path).toBe("acdb");
      expect(await walk(path + "?sort=updated&direction=desc"), path).toBe(
        "bdca",
      );
      expect(
        await walk(path + "?sort=updated&direction=desc&since=300"),
        path,
      ).toBe("bdc");
      // A cursor of the other order would start somewhere else, so it's refused.
      expect(
        (await call(stub, MEMBER, "GET", path + "?sort=updated&cursor=3"))
          .status,
        path,
      ).toBe(400);
    }
  });

  it("reads a page's own comments by when they changed, however deep the page is", async () => {
    const { stub } = await repo("public", fakes(new Map([[MEMBER, "write"]])));
    await call(stub, OWNER, "POST", "/issues", { title: "Long" });
    await call(stub, MEMBER, "POST", "/issues/1/comments", { body: "first" });
    await runInDurableObject(stub, (_i, state) => {
      const { sql } = state.storage;
      const columns = sql
        .exec<{ name: string }>(
          "SELECT name FROM pragma_table_info('issue_comments') WHERE name NOT IN ('comment_id', 'created_at')",
        )
        .toArray()
        .map((c) => c.name)
        .join(", ");
      sql.exec(
        "WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000) " +
          `INSERT INTO issue_comments (created_at, ${columns}) ` +
          `SELECT i, ${columns} FROM n, (SELECT * FROM issue_comments LIMIT 1)`,
      );
    });
    for (const [direction, cursor] of [
      ["desc", ""],
      ["desc", "&cursor=1000.1001"],
      ["asc", "&cursor=2000.2001"],
      ["asc", "&cursor=2000.2001&since=10"],
    ] as const) {
      const used = await rowsOf(stub, async () => {
        const { body } = await call(
          stub,
          MEMBER,
          "GET",
          `/issues/comments?sort=updated&direction=${direction}&limit=5${cursor}`,
        );
        expect((body as { items: unknown[] }).items).toHaveLength(5);
      });
      expect(used.read, direction + cursor).toBeLessThan(100);
    }
    // In the order they were made, what changed since a time: the last ten made, and an old one edited.
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec(
        "UPDATE issue_comments SET updated_at = 2995 WHERE comment_id = 101",
      );
      state.storage.sql.exec(
        "UPDATE issue_comments SET created_at = 0 WHERE comment_id = 1",
      );
    });
    const listed = async (query: string) => {
      let ids: number[] = [];
      const used = await rowsOf(stub, async () => {
        const { body } = await call(
          stub,
          MEMBER,
          "GET",
          "/issues/comments?limit=5&" + query,
        );
        ids = (body as { items: { commentId: number }[] }).items.map(
          (c) => c.commentId,
        );
      });
      expect(used.read, query).toBeLessThan(150);
      return ids;
    };
    expect(await listed("since=2991")).toEqual([101, 2992, 2993, 2994, 2995]);
    expect(await listed("since=2991&cursor=2998")).toEqual([2999, 3000, 3001]);
    expect(
      await listed("since=2991&sort=created&direction=desc&cursor=2993"),
    ).toEqual([2992, 101]);
    // Most of them changed since: by id, from the first.
    expect(await listed("since=10")).toEqual([11, 12, 13, 14, 15]);
  });
});

describe("a send with its box's id (githost#787)", () => {
  const ID = "6f1c0f0e-7f0e-4b52-9d59-0c9a1c0d1787";
  /** `path`, posted twice with one id. */
  const twice = async (
    stub: DurableObjectStub<RepoDomain>,
    who: number,
    path: string,
    body: object,
  ) => [
    await call(stub, who, "POST", path, { ...body, sentId: ID }),
    await call(stub, who, "POST", path, { ...body, sentId: ID }),
  ];
  const settle = (stub: DurableObjectStub<RepoDomain>, who: number, id = ID) =>
    call(stub, who, "POST", "/sends/" + id + "/settle");

  it("makes one comment, one issue, one review and one line comment of two, tells nobody twice, and answers with the first", async () => {
    for (const kind of ["issue", "comment", "review", "line-comment"]) {
      const f = fakes(new Map([[MEMBER, "write"]]));
      const { stub, repoId } = await repo("public", f);
      await call(stub, OWNER, "POST", "/pulls", {
        title: "Wrap the header",
        head: { ref: "wrap", oid: B, repoId },
        base: { ref: "main", oid: A, repoId },
      });
      await drained(stub);
      f.told.length = 0;
      const send = {
        issue: { path: "/issues", body: { title: "Tides", body: "Are late" } },
        comment: { path: "/issues/1/comments", body: { body: "Looks right" } },
        review: {
          path: "/pulls/1/reviews",
          body: { event: "APPROVE", body: "Good" },
        },
        "line-comment": {
          path: "/pulls/1/comments",
          body: { body: "Here", path: "a.ts", line: 1, side: "RIGHT" },
        },
      }[kind];
      if (send === undefined) throw new Error(kind);
      const [first, again] = await twice(stub, MEMBER, send.path, {
        ...send.body,
        mentions: [OTHER],
      });
      expect([kind, first?.status, again?.status]).toEqual([kind, 201, 201]);
      expect(again?.body).toEqual({
        ...(first?.body as object),
        sentBefore: { same: true },
      });
      await drained(stub);
      expect([
        kind,
        f.told.filter((t) => t.startsWith(String(OTHER) + " ")).length,
      ]).toEqual([kind, 1]);
      const settled = await settle(stub, MEMBER);
      expect(settled.body).toEqual({
        sent: expect.objectContaining({
          kind,
          number: kind === "issue" ? 2 : 1,
        }) as unknown,
      });
    }
  });

  it("drafts one comment of two and submits one review of two, whatever has become of the review since", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]));
    const { stub, repoId } = await repo("public", f);
    await call(stub, OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    const pending = "/pulls/1/reviews/pending";
    const line = { body: "Here", path: "a.ts", line: 1, side: "RIGHT" };
    const drafts = async () => {
      const r = await call(stub, MEMBER, "GET", pending);
      return r.status === 404
        ? null
        : (r.body as { comments: { body: string }[] }).comments.map(
            (c) => c.body,
          );
    };
    // The first starts the review; sent again, there's still the one, and its author is told of it.
    const [first, again] = await twice(
      stub,
      MEMBER,
      pending + "/comments",
      line,
    );
    expect([first?.status, again?.status]).toEqual([201, 201]);
    expect(again?.body).toEqual({
      ...(first?.body as object),
      sentBefore: { same: true },
    });
    expect(await drafts()).toEqual(["Here"]);
    if (first === undefined) throw new Error("nothing was drafted");
    const { commentId } = first.body as { commentId: number };
    expect((await settle(stub, MEMBER)).body).toMatchObject({
      sent: { kind: "draft", number: 1, made: commentId },
    });
    // The same box posting it on its own instead isn't told that a draft is posted.
    const alone = await call(stub, MEMBER, "POST", "/pulls/1/comments", {
      ...line,
      sentId: ID,
    });
    expect([alone.status, alone.body]).toEqual([
      422,
      expect.objectContaining({ type: "used" }),
    ]);
    // One more joins it, as from a tab that didn't know the review had started.
    const next = "1f1c0f0e-7f0e-4b52-9d59-0c9a1c0d1787";
    const second = await call(stub, MEMBER, "POST", pending + "/comments", {
      ...line,
      body: "And here",
      sentId: next,
    });
    expect(second.status).toBe(201);
    expect(await drafts()).toEqual(["Here", "And here"]);
    // Deleted since, it isn't drafted again.
    const gone = (second.body as { commentId: number }).commentId;
    await call(stub, MEMBER, "DELETE", pending + "/comments/" + String(gone));
    expect(
      (
        await call(stub, MEMBER, "POST", pending + "/comments", {
          ...line,
          body: "And here",
          sentId: next,
        })
      ).status,
    ).toBe(410);

    f.told.length = 0;
    const submit = {
      event: "COMMENT",
      body: "Two things",
      mentions: [OTHER],
      sentId: "2f1c0f0e-7f0e-4b52-9d59-0c9a1c0d1787",
    };
    const sent = await call(stub, MEMBER, "POST", pending + "/events", submit);
    expect(sent.status).toBe(200);
    // A review begun since is left as it is: the second answers with the first's.
    await call(stub, MEMBER, "POST", pending + "/comments", {
      ...line,
      body: "Later",
    });
    const resent = await call(
      stub,
      MEMBER,
      "POST",
      pending + "/events",
      submit,
    );
    expect(resent.body).toEqual({
      ...(sent.body as object),
      sentBefore: { same: true },
    });
    expect(await drafts()).toEqual(["Later"]);
    // From a page opened since, with no pending review on it, the same box says the same.
    const plain = await call(stub, MEMBER, "POST", "/pulls/1/reviews", submit);
    expect(plain.body).toEqual(resent.body);
    await drained(stub);
    expect(f.told.filter((t) => t.startsWith(String(OTHER) + " ")).length).toBe(
      1,
    );
    // The drafted comment, submitted by now, is still what its id made.
    const late = await call(stub, MEMBER, "POST", pending + "/comments", {
      ...line,
      sentId: ID,
    });
    expect(late.body).toEqual({ commentId, sentBefore: { same: true } });
    expect(await drafts()).toEqual(["Later"]);
  });

  it("answers other words with the first's and says they differ, and an edit since doesn't make them", async () => {
    const { stub } = await repo("public", fakes());
    await call(stub, OWNER, "POST", "/issues", { title: "A" });
    const at = "/issues/1/comments";
    const [first] = await twice(stub, OTHER, at, { body: "Sent" });
    const commentId = (first?.body as { commentId: number } | undefined)
      ?.commentId;
    await call(stub, OTHER, "PATCH", "/issues/comments/" + String(commentId), {
      body: "Edited",
    });
    const same = await call(stub, OTHER, "POST", at, {
      body: "Sent",
      sentId: ID,
    });
    expect(same.body).toMatchObject({
      commentId,
      body: "Edited",
      sentBefore: { same: true },
    });
    const other = await call(stub, OTHER, "POST", at, {
      body: "Other",
      sentId: ID,
    });
    expect(other.body).toMatchObject({
      commentId,
      sentBefore: { same: false },
    });
  });

  it("keeps an id to its author, its kind and its issue, and never posts again what's been deleted", async () => {
    const { stub } = await repo("public", fakes());
    await call(stub, OWNER, "POST", "/issues", { title: "A" });
    await call(stub, OWNER, "POST", "/issues", { title: "B" });
    const send = (who: number, on: number) =>
      call(stub, who, "POST", "/issues/" + String(on) + "/comments", {
        body: "Sent",
        sentId: ID,
      });
    const first = await send(OTHER, 1);
    expect((await send(OWNER, 1)).body).not.toHaveProperty("sentBefore");
    expect((await send(OTHER, 2)).status).toBe(422);
    expect(
      (await call(stub, OTHER, "POST", "/issues", { title: "C", sentId: ID }))
        .status,
    ).toBe(422);
    const { commentId } = first.body as { commentId: number };
    await call(stub, OTHER, "DELETE", "/issues/comments/" + String(commentId));
    expect((await send(OTHER, 1)).status).toBe(410);
    expect(
      (
        await call(stub, OTHER, "POST", "/issues/1/comments", {
          body: "x",
          sentId: "two words",
        })
      ).status,
    ).toBe(422);
  });

  it("holds to 'it wasn't posted' once it's said so, and keeps nothing of a send that was refused", async () => {
    const { stub } = await repo("public", fakes());
    await call(stub, OWNER, "POST", "/issues", { title: "A" });
    const at = "/issues/1/comments";
    // Blank, so refused: the id still works.
    expect(
      (await call(stub, OTHER, "POST", at, { body: " ", sentId: ID })).status,
    ).toBe(422);
    expect(
      (await call(stub, OTHER, "POST", at, { body: "Sent", sentId: ID }))
        .status,
    ).toBe(201);
    const late = "9a0b7c52-1f0e-4b52-9d59-0c9a1c0d1787";
    expect((await settle(stub, OTHER, late)).body).toEqual({ sent: null });
    expect((await settle(stub, OTHER, late)).body).toEqual({ sent: null });
    const refused = await call(stub, OTHER, "POST", at, {
      body: "Late",
      sentId: late,
    });
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain("wasn't posted");
    // Another's is untouched by it.
    expect(
      (await call(stub, OWNER, "POST", at, { body: "Mine", sentId: late }))
        .status,
    ).toBe(201);
  });

  it("answers somebody who can't read a private repository as it answers anyone, before the id", async () => {
    const { stub } = await repo("private", fakes());
    await call(stub, OWNER, "POST", "/issues", { title: "A", sentId: ID });
    expect((await settle(stub, OTHER)).status).toBe(404);
  });
});

// A public repository's issues are open to everybody: they open them, comment on them and react. What orders the
// work, and what somebody else wrote, isn't theirs to change. Each row is asked by somebody with no more than that,
// who is refused, and then by somebody with triage, who isn't: so a row that would fail for everybody is seen.
describe("what a reader may not change on an issue", () => {
  const ROLES = new Map<number, Reach.RoleAnswer["role"]>([
    [MEMBER, "triage"],
    [OTHER, "read"],
  ]);
  /** The owner's: issue 1 (labeled, assigned, in a milestone, above 2), 2 (blocked by 1) and 3, and a comment on 1. */
  async function world(): Promise<{
    readonly stub: DurableObjectStub<RepoDomain>;
    readonly comment: number;
    readonly label: number;
  }> {
    const { stub } = await repo("public", fakes(ROLES));
    const mine = async (method: string, path: string, body?: unknown) => {
      const made = await call(stub, OWNER, method, path, body);
      expect(made.status, method + " " + path).toBeLessThan(300);
      return made.body;
    };
    await mine("PUT", "/labels/bug", { color: "ff0000" });
    await mine("PUT", "/labels/bug", { color: "00ff00" });
    await mine("POST", "/milestones", { title: "One" });
    await mine("PATCH", "/milestones/1", { title: "First" });
    for (const title of ["A", "B", "C"])
      await mine("POST", "/issues", { title });
    await mine("PATCH", "/issues/1", { title: "A again", milestone: 1 });
    await mine("PATCH", "/issues/1", { state: "closed" });
    await mine("PATCH", "/issues/1", { state: "open" });
    await mine("PUT", "/issues/1/labels", { labels: ["bug"] });
    await mine("PUT", "/issues/1/labels", { labels: [] });
    await mine("PUT", "/issues/1/labels", { labels: ["bug"] });
    await mine("POST", "/issues/1/assignees", { assignees: [OWNER] });
    await mine("POST", "/issues/1/sub_issues", { sub_issue_id: 2 });
    await mine("POST", "/issues/2/dependencies/blocked_by", { issue_id: 1 });
    const at = "/issues/1/comments";
    const { commentId } = (await mine("POST", at, { body: "Said" })) as {
      commentId: number;
    };
    await mine("PATCH", "/issues/comments/" + String(commentId), {
      body: "Said again",
    });
    const { labelId } = (await mine("GET", "/labels/bug")) as {
      labelId: number;
    };
    return { stub, comment: commentId, label: labelId };
  }

  type Ask = (w: {
    readonly comment: number;
    readonly label: number;
  }) => readonly [method: string, path: string, body?: unknown];
  const restore =
    (thing: (w: Parameters<Ask>[0]) => string): Ask =>
    (w) => [
      "POST",
      "/issues/versions/restore",
      { thingId: thing(w), version: 1 },
    ];
  const rows: readonly (readonly [what: string, ask: Ask])[] = [
    ["its title", () => ["PATCH", "/issues/1", { title: "Theirs" }]],
    ["its text", () => ["PATCH", "/issues/1", { body: "Theirs" }]],
    ["whether it's open", () => ["PATCH", "/issues/1", { state: "closed" }]],
    ["its labels", () => ["PUT", "/issues/1/labels", { labels: [] }]],
    ["a label it has", () => ["DELETE", "/issues/1/labels/bug"]],
    [
      "who it's assigned to",
      () => ["POST", "/issues/1/assignees", { assignees: [MEMBER] }],
    ],
    [
      "who it's taken from",
      () => ["DELETE", "/issues/1/assignees", { assignees: [OWNER] }],
    ],
    ["its lock", () => ["PUT", "/issues/1/lock", {}]],
    [
      "what's under it",
      () => ["POST", "/issues/1/sub_issues", { sub_issue_id: 3 }],
    ],
    [
      "what's taken from under it",
      () => ["DELETE", "/issues/1/sub_issue", { sub_issue_id: 2 }],
    ],
    [
      "what blocks it",
      () => ["POST", "/issues/3/dependencies/blocked_by", { issue_id: 1 }],
    ],
    [
      "what no longer blocks it",
      () => ["DELETE", "/issues/2/dependencies/blocked_by/1"],
    ],
    [
      "somebody else's comment",
      (w) => [
        "PATCH",
        "/issues/comments/" + String(w.comment),
        { body: "Theirs" },
      ],
    ],
    [
      "whether somebody else's comment stays",
      (w) => ["DELETE", "/issues/comments/" + String(w.comment)],
    ],
    [
      "which comment is pinned",
      (w) => ["PUT", "/issues/comments/" + String(w.comment) + "/pin"],
    ],
    ["a new label", () => ["PUT", "/labels/new", { color: "123456" }]],
    ["a label's color", () => ["PUT", "/labels/bug", { color: "123456" }]],
    ["whether a label stays", () => ["DELETE", "/labels/bug"]],
    ["a new milestone", () => ["POST", "/milestones", { title: "Two" }]],
    ["a milestone", () => ["PATCH", "/milestones/1", { title: "Theirs" }]],
    ["whether a milestone stays", () => ["DELETE", "/milestones/1"]],
    ["its title, put back", restore(() => "issue/1/title")],
    ["its state, put back", restore(() => "issue/1/state")],
    ["its labels, put back", restore(() => "issue/1/labels")],
    ["a comment, put back", restore((w) => "comment/" + String(w.comment))],
    ["a label, put back", restore((w) => "label/" + String(w.label))],
    ["a milestone, put back", restore(() => "milestone/1")],
  ];
  it.each(rows)("%s", async (_, ask) => {
    const w = await world();
    const [method, path, body] = ask(w);
    expect((await call(w.stub, OTHER, method, path, body)).status).toBe(403);
    const letIn = await call(w.stub, MEMBER, method, path, body);
    expect(letIn.status, JSON.stringify(letIn.body)).toBeLessThan(300);
  });

  it("a reaction, once the conversation is locked", async () => {
    const w = await world();
    const react = async (who: number, content: string) => {
      const at = "/issues/comments/" + String(w.comment) + "/reactions";
      return (await call(w.stub, who, "POST", at, { content })).status;
    };
    expect(await react(OTHER, "+1")).toBe(201);
    await call(w.stub, OWNER, "PUT", "/issues/1/lock", {});
    expect(await react(OTHER, "heart")).toBe(403);
    expect(await react(OWNER, "heart")).toBe(201);
  });
});

describe("what a reader may not change on a pull request", () => {
  const ROLES = new Map<number, Reach.RoleAnswer["role"]>([
    [MEMBER, "write"],
    [OTHER, "read"],
  ]);
  interface World {
    readonly stub: DurableObjectStub<RepoDomain>;
    readonly review: number;
    readonly comment: number;
    readonly discarded: number;
  }
  /**
   * The owner's pull request 1, a member's review of it with a comment on a line, and the review the member
   * wrote and threw away. Everything on it has an earlier version.
   */
  async function world(): Promise<World> {
    const { stub, repoId } = await repo("public", fakes(ROLES));
    const did = async (
      who: number,
      method: string,
      path: string,
      body?: unknown,
    ) => {
      const made = await call(stub, who, method, path, body);
      expect(
        made.status,
        `${method} ${path} ${JSON.stringify(made.body)}`,
      ).toBeLessThan(300);
      return made.body;
    };
    await did(OWNER, "POST", "/pulls", {
      title: "Wrap the header",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    });
    for (const draft of [true, false])
      await did(OWNER, "PATCH", "/pulls/1", { draft });
    for (const method of ["POST", "DELETE", "POST"])
      await did(OWNER, method, "/pulls/1/requested_reviewers", {
        reviewers: [MEMBER],
      });
    const comments = [{ path: "a.ts", line: 1, body: "Hmm." }];
    await did(MEMBER, "POST", "/pulls/1/reviews", { comments });
    const drafted = (await did(
      MEMBER,
      "GET",
      "/pulls/1/reviews/pending",
    )) as Pulls.PendingReviewVal;
    await did(MEMBER, "DELETE", "/pulls/1/reviews/pending");
    const { reviewId: review } = (await did(
      MEMBER,
      "POST",
      "/pulls/1/reviews",
      { event: "REQUEST_CHANGES", body: "Not yet.", comments },
    )) as { reviewId: number };
    await did(MEMBER, "PUT", `/pulls/1/reviews/${String(review)}`, {
      body: "Not yet, again.",
    });
    const listed = (await did(OWNER, "GET", "/pulls/1/comments")) as {
      items: readonly { commentId: number }[];
    };
    const [on] = listed.items;
    if (on === undefined) throw new Error("no comment on a line");
    await did(MEMBER, "PATCH", `/pulls/comments/${String(on.commentId)}`, {
      body: "Hmm, why?",
    });
    for (const resolved of [true, false])
      await did(
        OWNER,
        "PUT",
        `/pulls/comments/${String(on.commentId)}/resolution`,
        { resolved },
      );
    return {
      stub,
      review,
      comment: on.commentId,
      discarded: drafted.review.reviewId,
    };
  }

  type Ask = (
    w: World,
  ) => readonly [method: string, path: string, body?: unknown];
  const things: readonly (readonly [what: string, (w: World) => string])[] = [
    ["a review", (w) => "review/" + String(w.review)],
    ["a comment on a line", (w) => "review-comment/" + String(w.comment)],
    ["a thread", (w) => "thread/" + String(w.comment)],
    ["who's asked to review", () => "pull/1/reviewers"],
    ["whether it's a draft", () => "pull/1/draft"],
  ];
  const rows: readonly (readonly [what: string, ask: Ask])[] = [
    ["whether it's a draft", () => ["PATCH", "/pulls/1", { draft: true }]],
    [
      "who's asked to review",
      () => ["DELETE", "/pulls/1/requested_reviewers", { reviewers: [MEMBER] }],
    ],
    [
      "somebody else's review",
      (w) => ["PUT", `/pulls/1/reviews/${String(w.review)}`, { body: "Yes." }],
    ],
    [
      "whether somebody else's review stands",
      (w) => [
        "PUT",
        `/pulls/1/reviews/${String(w.review)}/dismissals`,
        { message: "Done." },
      ],
    ],
    [
      "somebody else's comment on a line",
      (w) => ["PATCH", `/pulls/comments/${String(w.comment)}`, { body: "Yes" }],
    ],
    [
      "whether somebody else's comment on a line stays",
      (w) => ["DELETE", `/pulls/comments/${String(w.comment)}`],
    ],
    [
      "whether a thread is settled",
      (w) => [
        "PUT",
        `/pulls/comments/${String(w.comment)}/resolution`,
        { resolved: true },
      ],
    ],
    ...things.map(([what, thingId]): readonly [string, Ask] => [
      what + ", put back",
      (w) => [
        "POST",
        "/pulls/versions/restore",
        { thingId: thingId(w), version: 1 },
      ],
    ]),
  ];
  it.each(rows)("%s", async (_, ask) => {
    const w = await world();
    const [method, path, body] = ask(w);
    expect((await call(w.stub, OTHER, method, path, body)).status).toBe(403);
    const letIn = await call(w.stub, MEMBER, method, path, body);
    expect(letIn.status, JSON.stringify(letIn.body)).toBeLessThan(300);
  });

  it("the words of a review, even to who owns the repository", async () => {
    const w = await world();
    const at = `/pulls/1/reviews/${String(w.review)}`;
    const words = async () =>
      ((await call(w.stub, null, "GET", at)).body as { body: string }).body;
    expect(
      (await call(w.stub, OWNER, "PUT", at, { body: "Yes." })).status,
    ).toBe(403);
    const back = { thingId: `review/${String(w.review)}`, version: 1 };
    expect(
      (await call(w.stub, OWNER, "POST", "/pulls/versions/restore", back))
        .status,
    ).toBe(403);
    expect(await words()).toBe("Not yet, again.");
  });

  it("a dismissed review, given its verdict back", async () => {
    const w = await world();
    const review = String(w.review);
    await call(w.stub, OWNER, "PUT", `/pulls/1/reviews/${review}/dismissals`, {
      message: "Done.",
    });
    const back = async (who: number) =>
      (
        await call(w.stub, who, "POST", "/pulls/versions/restore", {
          thingId: "review/" + review,
          version: 2,
        })
      ).status;
    expect(await back(OTHER)).toBe(403);
    expect(await back(MEMBER)).toBe(204);
  });

  it.each(things)(
    "the earlier versions of %s, which they don't see",
    async (_, thingId) => {
      const w = await world();
      const thing = thingId(w);
      const read = async (who: number) =>
        (await call(w.stub, who, "GET", "/pulls/versions?thing=" + thing))
          .status;
      const remove = async (who: number) =>
        (
          await call(w.stub, who, "POST", "/pulls/versions/delete", {
            thingId: thing,
            version: 1,
          })
        ).status;
      expect([await read(OTHER), await remove(OTHER)]).toEqual([404, 404]);
      expect([await read(MEMBER), await remove(MEMBER)]).toEqual([200, 204]);
    },
  );

  it("a review somebody threw away, which only they find, whoever else asks", async () => {
    const w = await world();
    const thing = "pending/" + String(w.discarded);
    const version = async (who: number, what: "restore" | "delete") =>
      (
        await call(w.stub, who, "POST", "/pulls/versions/" + what, {
          thingId: thing,
          version: 1,
        })
      ).status;
    // Read, put back, then taken out of the history.
    const ask = async (who: number) => [
      (await call(w.stub, who, "GET", "/pulls/versions?thing=" + thing)).status,
      await version(who, "restore"),
      await version(who, "delete"),
    ];
    for (const who of [OWNER, OTHER])
      expect(await ask(who)).toEqual([404, 403, 404]);
    expect(await ask(MEMBER)).toEqual([200, 204, 204]);
  });
});

describe("a key in what somebody writes (githost#1168)", () => {
  /** Signed in, with no part in the repository or the comment. */
  const STRANGER = 987_654;
  // Made up as the test runs, so no scanner takes this file for a leak.
  const KEY = "sk_live_" + "aB3dE5fG7hJ9kLmNpQrStUvW";
  const OTHER_KEY = "sk_live_" + "zY8xW6vU4tS2rQpNmLkJhGfE";
  const HOLDS = `Here it is:\n${KEY}`;
  const messageOf = (r: { body: unknown }): string =>
    String((r.body as { message?: unknown }).message);

  it("is refused by every route that stores words there, before anything is stored, and never repeated", async () => {
    const { stub, repoId } = await repo("public", fakes());
    const pull = {
      title: "Wrap",
      head: { ref: "wrap", oid: B, repoId },
      base: { ref: "main", oid: A, repoId },
    };
    const line = { path: "a.ts", line: 1, body: "Nit" };
    const ok = async (method: string, path: string, body: unknown) => {
      const r = await call(stub, OWNER, method, path, body);
      expect(r.status, `${method} ${path}`).toBeLessThan(300);
      return r.body as { commentId: number; reviewId: number };
    };
    await ok("POST", "/issues", { title: "Online" });
    await ok("POST", "/pulls", pull);
    const said = await ok("POST", "/issues/1/comments", { body: "Hello" });
    const onLine = await ok("POST", "/pulls/2/comments", line);
    const review = await ok("POST", "/pulls/2/reviews", {
      event: "COMMENT",
      body: "Fine",
    });
    const draft = await ok("POST", "/pulls/2/reviews/pending/comments", line);
    const before = await call(stub, OWNER, "GET", "/issues/1/page");
    for (const [method, path, body, where] of [
      ["POST", "/issues", { title: KEY }, "its title line 1"],
      [
        "POST",
        "/issues",
        { title: "A", body: HOLDS },
        "its description line 2",
      ],
      ["PATCH", "/issues/1", { body: HOLDS }, "its description line 2"],
      [
        "POST",
        "/issues/1/promote",
        { item: "Set it up", title: "Set it up", body: HOLDS },
        "its description line 2",
      ],
      ["PUT", "/labels/cards", { description: KEY }, "its description line 1"],
      ["PUT", "/labels/cards", { newName: KEY }, "its name line 1"],
      ["POST", "/issues/1/labels", { labels: [KEY] }, "a label's name line 1"],
      ["PUT", "/issues/1/labels", { labels: [KEY] }, "a label's name line 1"],
      ["PATCH", "/issues/1", { labels: [KEY] }, "a label's name line 1"],
      [
        "POST",
        "/issues",
        { title: "A", labels: [KEY] },
        "a label's name line 1",
      ],
      ["POST", "/milestones", { title: KEY }, "its title line 1"],
      [
        "POST",
        "/milestones",
        { title: "May", description: HOLDS },
        "its description line 2",
      ],
      ["POST", "/issues/1/comments", { body: HOLDS }, "its text line 2"],
      [
        "PATCH",
        `/issues/comments/${String(said.commentId)}`,
        { body: HOLDS },
        "its text line 2",
      ],
      [
        "POST",
        "/pulls",
        { ...pull, head: { ref: "other", oid: B, repoId }, body: HOLDS },
        "its description line 2",
      ],
      ["PATCH", "/pulls/2", { title: KEY }, "its title line 1"],
      [
        "POST",
        "/pulls/2/reviews",
        { event: "COMMENT", body: HOLDS },
        "its text line 2",
      ],
      [
        "POST",
        "/pulls/2/reviews",
        {
          event: "COMMENT",
          body: "See",
          comments: [{ ...line, body: HOLDS }],
        },
        "its comment on a.ts line 2",
      ],
      [
        "PUT",
        `/pulls/2/reviews/${String(review.reviewId)}`,
        { body: HOLDS },
        "its text line 2",
      ],
      [
        "POST",
        "/pulls/2/comments",
        { ...line, body: HOLDS },
        "its text line 2",
      ],
      [
        "PATCH",
        `/pulls/comments/${String(onLine.commentId)}`,
        { body: HOLDS },
        "its text line 2",
      ],
      [
        "POST",
        "/pulls/2/reviews/pending/comments",
        { ...line, body: HOLDS },
        "its text line 2",
      ],
      [
        "PATCH",
        `/pulls/2/reviews/pending/comments/${String(draft.commentId)}`,
        { body: HOLDS },
        "its text line 2",
      ],
      [
        "POST",
        "/pulls/2/reviews/pending/events",
        { event: "COMMENT", body: HOLDS },
        "its text line 2",
      ],
    ] as const) {
      const r = await call(stub, OWNER, method, path, body);
      const at = `${method} ${path}`;
      expect([at, r.status]).toEqual([at, 422]);
      expect(messageOf(r), at).toContain(`Stripe API Key in ${where}`);
      expect(JSON.stringify(r.body), at).not.toContain(KEY.slice(8));
    }
    expect((await call(stub, OWNER, "GET", "/issues/1/page")).body).toEqual(
      before.body,
    );
  });

  it("goes in once its writer says it isn't real, for them alone, and then stops no later edit", async () => {
    const { stub } = await repo("public", fakes());
    const post = (who: number, body: string) =>
      call(stub, who, "POST", "/issues/1/comments", { body });
    await call(stub, OWNER, "POST", "/issues", { title: "Online" });
    const refused = await post(OTHER, HOLDS);
    const placeholder =
      /placeholder_id ([0-9A-Za-z]{27})/.exec(messageOf(refused))?.[1] ?? "";
    const allow = (who: number) =>
      call(stub, who, "POST", "/secret-scanning/push-protection-bypasses", {
        placeholder_id: placeholder,
        reason: "false_positive",
      });
    expect((await allow(MEMBER)).status).toBe(404);
    expect((await allow(OTHER)).status).toBe(200);
    expect((await post(OWNER, HOLDS)).status).toBe(422);
    const made = await post(OTHER, HOLDS);
    expect(made.status).toBe(201);
    const { commentId } = made.body as { commentId: number };
    // Somebody who took no bypass may still change the text around it, and take it out, but add no other.
    const edit = (body: string) =>
      call(stub, OWNER, "PATCH", `/issues/comments/${String(commentId)}`, {
        body,
      });
    expect((await edit(HOLDS + "\n\n- [x] Seen")).status).toBe(200);
    expect((await edit(HOLDS + "\n" + OTHER_KEY)).status).toBe(422);
    expect((await edit("Taken out")).status).toBe(200);
    expect((await edit(HOLDS)).status).toBe(422);
    // Nor is it shown to everybody again by a restore, and only somebody who may read the history hears what's in it.
    const restore = (who: number) =>
      call(stub, who, "POST", "/issues/versions/restore", {
        thingId: `comment/${String(commentId)}`,
        version: 2,
      });
    const back = await restore(OWNER);
    expect(back.status).toBe(422);
    expect(messageOf(back)).toContain("Stripe API Key in its text line 2");
    const stranger = await restore(STRANGER);
    expect(stranger.status).toBe(403);
    expect(messageOf(stranger)).not.toContain("Stripe");
  });

  it("finds a new key past more old ones than a refusal names, and lets the old ones be taken out", async () => {
    const { stub } = await repo("public", fakes());
    // As an import or an earlier release left it: more keys than are named at once, stored without being looked at.
    const old = Array.from(
      { length: 40 },
      (_, i) =>
        "sk_live_" + "aB3dE5fG7hJ9kLmNpQrStU" + String(i).padStart(2, "0"),
    );
    await call(stub, OWNER, "POST", "/issues", { title: "Online" });
    await runInDurableObject(stub, (_, state) => {
      state.storage.sql.exec(
        "UPDATE issues SET body = ? WHERE number = 1",
        old.join("\n"),
      );
    });
    const edit = (lines: readonly string[]) =>
      call(stub, OWNER, "PATCH", "/issues/1", { body: lines.join("\n") });
    const added = await edit([...old, KEY]);
    expect(added.status).toBe(422);
    expect(messageOf(added)).toContain(
      "Stripe API Key in its description line 41",
    );
    const own = "ghp_" + "a".repeat(43) + ".1.42";
    const ours = await edit([...old, own]);
    expect(ours.status).toBe(422);
    expect(messageOf(ours)).toContain("a githost credential");
    expect((await edit(old.slice(0, 39))).status).toBe(200);
    // Nor does an old label that holds one stop anybody from putting it on an issue.
    await call(stub, OWNER, "PUT", "/labels/cards", { color: "ededed" });
    await runInDurableObject(stub, (_, state) => {
      state.storage.sql.exec("UPDATE labels SET name = ?", KEY);
    });
    const put = { labels: [KEY] };
    expect(
      (await call(stub, OWNER, "POST", "/issues/1/labels", put)).status,
    ).toBe(200);
  });
});
