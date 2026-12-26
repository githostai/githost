// Deployments, their statuses and environments over HTTP, in the Workers runtime: the Repo object's
// routes with fake ports (the Tenant's role from a map). Covers a deployment of a branch, a tag and a
// commit by id, required contexts' 409, statuses moving their deployment, auto_inactive, the delete
// rule, environments made by a deployment and by PUT, and who may.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type { Principal, Sub } from "@githost/lib/claims";
import * as Acts from "../src/acts/acts.ts";
import type * as Deployments from "../src/deployments/deployments.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { NO_BEACON } from "./fixtures/beacon-fake.ts";
import { NO_CROSS_REFS, NO_PROJECTS } from "./fixtures/cross-refs-fake.ts";
import { NO_WEBHOOKS } from "./fixtures/webhooks-fake.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { unusedForks } from "./fixtures/forks-port.ts";
import { NO_JOBS } from "./fixtures/jobs-fake.ts";
import { NO_PLANNER } from "./fixtures/planner-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { overDeclared, rowsOf, type Use } from "./rows-of.ts";
import { OBJECT_ROUTES, OBJECT_ROWS } from "../src/routes.ts";
import environmentCount from "../migrations/deployments/0003-filters-and-count.sql";
import replacedLogs from "../migrations/deployments/0004-replaced-logs.sql";

const OWNER = 11;
const STRANGER = 22;
const MEMBER = 33;

const A = "a".repeat(40);
const B = "b".repeat(40);

interface Fakes {
  /** The Tenant's role calls, by account. */
  readonly calls: string[];
  readonly ports: Repo.Ports;
}

function fakes(
  roles: ReadonlyMap<number, Reach.RoleAnswer["role"]> = new Map(),
  room = true,
  paths: readonly string[] = [],
): Fakes {
  const calls: string[] = [];
  return {
    calls,
    ports: {
      jobs: NO_JOBS,
      planner: NO_PLANNER,
      tenant: {
        approvers: () => Promise.resolve([]),
        roles: () => Promise.reject(new Error("no roles batch here")),
        role: async (_t, q) => {
          calls.push("role " + String(q.accountId));
          return {
            role: roles.get(q.accountId) ?? null,
            inside: (roles.get(q.accountId) ?? null) !== null,
            epoch: 1,
            refs: [],
            paths:
              paths.length === 0
                ? []
                : [
                    {
                      accountId: q.accountId,
                      login: "u" + String(q.accountId),
                      patterns: paths,
                    },
                  ],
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
        reserve: async (_t, r) => {
          calls.push("reserve " + r.use + " " + String(r.bytes));
          return room
            ? { ok: true, reservationId: "res-1" }
            : {
                ok: false,
                reason: "over-limit",
                message: "storage would exceed the plan",
              };
        },
        countImages: () => Promise.resolve(),
        chargeCi: () => Promise.resolve(),
        addAgentCi: () => Promise.resolve(),
        places: () => Promise.reject(new Error("no places here")),
        admitCi: () => Promise.resolve({ ok: true as const }),
        settle: async (_t, b) => {
          calls.push(
            "settle " +
              String(b.stored?.bytes ?? "-") +
              " " +
              (b.reservationId ?? "-"),
          );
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
        startable: async (_home, b) => ({
          states: b.agents.map(() => "could" as const),
        }),
        expandTeams: async () => ({ members: [], next: null }),
        teamMembers: async () => ({ members: [], next: null }),
        owns: async () => false,
        madeBy: () => Promise.resolve(null),
        hasMember: async () => false,
        issueTypes: async () => [],
        deliver: async (_t, b) => ({
          acked: b.events.at(-1)?.seq ?? 0,
          refused: [],
        }),
        removeStatus: () => Promise.resolve(),
        audit: () => Promise.resolve(),
        isPublic: async () => true,
        unlist: async () => undefined,
        standing: () => Promise.reject(new Error("no standing reads here")),
      },
      engine: noEngine,
      forks: unusedForks,
      beacon: NO_BEACON,
      crossRefs: NO_CROSS_REFS,
      projectFacts: NO_PROJECTS,
      webhooks: NO_WEBHOOKS,
      inbox: {
        deliver: async (_a, b) => ({
          acked: b.events.at(-1)?.seq ?? 0,
          refused: [],
        }),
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
        wikiOf: async () => null,
        settle: () => Promise.reject(new Error("unused")),
        restore: async () => undefined,
        markDeleted: async () => undefined,
        release: async () => undefined,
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

const user = (id: number, login = "u" + String(id)): Principal => ({
  kind: "user",
  id,
  login,
  owner: null,
  chain: [],
  token: null,
  grantVersion: null,
  credential: { kind: "signed-in" },
  session: null,
});

/** A principal's seal, from auth. */
const sealOf = (id: number): Promise<string> =>
  testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: user(id) });

/** RepoService's own claim, as it mints it. */
const repoClaim = (sub: Sub): Promise<string> =>
  testSeal({ iss: "repo", key: TEST_KEYS.repoPrivate, sub });

type Stub = DurableObjectStub<RepoDomain>;

/** Construct `r<repoId>`, OWNER's and public, with main at A and dev at B. */
/**
 * The engine's `reach` (objects-own.ts reachOf): each of `reached` is a commit the repository's tips
 * reach; any other id is a commit stored here that nothing reaches. Every call is put in `asked`.
 */
function reachFake(asked: unknown[], reached: readonly string[]) {
  return async <T>(_g: unknown, action: string, params: unknown) => {
    asked.push({ action, params });
    const { oid } = params as { readonly oid: string };
    const known = reached.includes(oid);
    return {
      ok: true as const,
      value: { kind: "commit", known, forward: null } as T,
    };
  };
}

async function repo(repoId: number, f: Fakes, ownerId = OWNER): Promise<Stub> {
  const stub = env.RepoDomain.getByName("r" + String(repoId)) as Stub;
  await runInDurableObject(stub, (instance: RepoDomain) => {
    instance.ports = f.ports;
  });
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: {
      Authorization:
        "Bearer " +
        (await repoClaim({
          kind: "service",
          purpose: "construct",
          anonymous: true,
        })),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId,
      tenantId: ownerId,
      name: "web",
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
  await runInDurableObject(
    stub,
    (_i: RepoDomain, state: DurableObjectState) => {
      RefsSql.apply(
        state.storage.sql,
        [
          {
            name: "refs/heads/main",
            old: "0".repeat(40),
            new: A,
            forced: false,
          },
          {
            name: "refs/heads/dev",
            old: "0".repeat(40),
            new: B,
            forced: false,
          },
        ],
        {
          act: Acts.nobody,
          reason: "push",
          session: null,
        },
        Date.now(),
        true,
      );
    },
  );
  return stub;
}

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

/** One call to the object, with `auth` as the bearer (none when null). */
async function call(
  stub: Stub,
  auth: string | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> {
  const res = await stub.fetch("https://repo" + path, {
    method,
    headers: {
      ...(auth === null ? {} : { Authorization: "Bearer " + auth }),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text) };
}

const as = async (
  stub: Stub,
  who: number,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> => call(stub, await sealOf(who), method, path, body);

const deployment = (a: Answer): Deployments.Val => a.body as Deployments.Val;
const status = (a: Answer): Deployments.StatusVal =>
  a.body as Deployments.StatusVal;

function sqlOf<T>(
  stub: Stub,
  fn: (sql: DurableObjectState["storage"]["sql"]) => T,
): Promise<T> {
  return runInDurableObject(stub, (_i: RepoDomain, state: DurableObjectState) =>
    fn(state.storage.sql),
  );
}

/** A commit status at `oid` as ci keeps its newest: rank 0 failing, 1 pending, 2 passing. */
const statusAt = (stub: Stub, oid: string, context: string, rank: number) =>
  sqlOf(stub, (sql) => {
    sql.exec(
      "INSERT OR REPLACE INTO ci_status_latest (oid, context, status_id, rank) VALUES (?, ?, ?, ?)",
      oid,
      context,
      1,
      rank,
    );
  });

let nextRepo = 7600;

/** A PUT that asks nothing of a job: its rules are whole in each. */
const NO_RULES = {
  waitMinutes: 0,
  preventSelfReview: false,
  reviewers: [],
  refs: null,
};

describe("deployments", () => {
  it("deploys a branch's tip to production by default, and makes the environment", async () => {
    const f = fakes();
    const repoId = nextRepo++;
    const stub = await repo(repoId, f);
    const made = await as(stub, OWNER, "POST", "/deployments", {
      ref: "main",
      requiredContexts: [],
      payload: { web: true },
      description: "Ship it",
    });
    expect(made.status).toBe(201);
    expect(deployment(made)).toMatchObject({
      repoId,
      deploymentId: 1,
      sha: A,
      ref: "main",
      task: "deploy",
      payload: { web: true },
      environment: "production",
      originalEnvironment: "production",
      description: "Ship it",
      creator: { accountId: OWNER, ownerId: null },
      transient: false,
      production: true,
      environmentUrl: "",
    });
    expect(deployment(made).state).toBeUndefined();
    const envs = await as(stub, STRANGER, "GET", "/environments");
    expect(envs.body).toMatchObject({
      total: 1,
      items: [{ name: "production", environmentId: 1 }],
      newest: [{ deploymentId: 1 }],
    });

    // Another environment, named with another case, is the one environment.
    const staging = await as(stub, OWNER, "POST", "/deployments", {
      ref: "dev",
      environment: "Staging",
      requiredContexts: [],
      payload: "a string",
    });
    expect(deployment(staging)).toMatchObject({
      sha: B,
      environment: "Staging",
      production: false,
      payload: "a string",
    });
    const again = await as(stub, OWNER, "POST", "/deployments", {
      ref: "dev",
      environment: "staging",
      requiredContexts: [],
    });
    expect(deployment(again).environment).toBe("Staging");
    expect((await as(stub, OWNER, "GET", "/environments")).body).toMatchObject({
      total: 2,
    });

    // Lists: newest first, by environment (any case), by sha, by ref.
    const list = async (q: string): Promise<number[]> =>
      (
        (await as(stub, STRANGER, "GET", "/deployments" + q)).body as {
          items: Deployments.Val[];
        }
      ).items.map((d) => d.deploymentId);
    expect(await list("")).toEqual([3, 2, 1]);
    expect(await list("?environment=STAGING")).toEqual([3, 2]);
    expect(await list("?sha=" + A)).toEqual([1]);
    expect(await list("?ref=dev&limit=1")).toEqual([3]);
    // By task, and each filter beside another: one walks its index, the rest are checked on each row.
    expect(await list("?task=deploy&limit=2")).toEqual([3, 2]);
    expect(await list("?task=migrate")).toEqual([]);
    expect(await list("?ref=dev&environment=Staging")).toEqual([3, 2]);
    expect(await list("?ref=dev&environment=production")).toEqual([]);
    expect(await list("?sha=" + B + "&ref=main")).toEqual([]);
    expect(await list("?task=deploy&environment=production")).toEqual([1]);
    expect(await list("?before=3&limit=1")).toEqual([2]);
    // Of any of a few commits, so many of each, each commit once.
    expect(await list(`?commits=${A},${B}&limit=1`)).toEqual([3, 1]);
    expect(await list(`?commits=${B},${B},${"c".repeat(40)}`)).toEqual([3, 2]);
    for (const commits of [
      "main",
      Array.from({ length: 11 }, () => A).join(","),
    ])
      expect(
        (await as(stub, OWNER, "GET", "/deployments?commits=" + commits))
          .status,
      ).toBe(422);
    // The owner's reads and writes ask no Tenant; only the stranger's are asked.
    expect(f.calls.filter((c) => c !== "role " + String(STRANGER))).toEqual([]);
  });

  it("deploys a tag, and a commit by id the engine finds here; 422 for a ref naming nothing", async () => {
    const f = fakes();
    const asked: unknown[] = [];
    const C = "c".repeat(40);
    const ports: Repo.Ports = {
      ...f.ports,
      engine: { ...noEngine, code: reachFake(asked, [C]) },
    };
    const stub = await repo(nextRepo++, { ...f, ports });
    expect(
      (await as(stub, OWNER, "POST", "/releases", { tag: "v1" })).status,
    ).toBe(201);
    const post = (ref: string): Promise<Answer> =>
      as(stub, OWNER, "POST", "/deployments", { ref, requiredContexts: [] });
    expect(deployment(await post("v1")).sha).toBe(A);
    expect(deployment(await post("refs/tags/v1")).sha).toBe(A);
    // A branch's tip by id: no engine call.
    expect(deployment(await post(B)).sha).toBe(B);
    expect(asked).toEqual([]);
    expect(deployment(await post(C)).sha).toBe(C);
    expect(asked).toHaveLength(1);
    const none = await post("nope");
    expect(none.status).toBe(422);
    expect(none.body).toMatchObject({ message: "No ref found for: nope" });
    expect((await post("d".repeat(40))).status).toBe(422);
  });

  it("answers 409 while the commit's contexts don't pass, unless none are required", async () => {
    const f = fakes();
    const stub = await repo(nextRepo++, f);
    await statusAt(stub, A, "ci/build", 2);
    await statusAt(stub, A, "ci/lint", 0);
    const post = (body: object): Promise<Answer> =>
      as(stub, OWNER, "POST", "/deployments", { ref: "main", ...body });
    const refused = await post({});
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      message:
        "Conflict: Commit status checks failed for main (ci/lint: failure).",
    });
    expect((await post({ requiredContexts: ["ci/build"] })).status).toBe(201);
    // A required context nothing reported is pending.
    expect(
      (await post({ requiredContexts: ["ci/build", "ci/deploy"] })).body,
    ).toMatchObject({
      message:
        "Conflict: Commit status checks failed for main (ci/deploy: pending).",
    });
    expect((await post({ requiredContexts: [] })).status).toBe(201);
    await statusAt(stub, A, "ci/lint", 2);
    expect((await post({})).status).toBe(201);
  });

  it("moves a deployment with each status, and a success marks the earlier ones inactive", async () => {
    const f = fakes();
    const stub = await repo(nextRepo++, f);
    const deploy = async (): Promise<number> =>
      deployment(
        await as(stub, OWNER, "POST", "/deployments", {
          ref: "main",
          environment: "qa",
          requiredContexts: [],
        }),
      ).deploymentId;
    const one = await deploy();
    const report = (id: number, body: object): Promise<Answer> =>
      as(stub, OWNER, "POST", "/deployments/" + String(id) + "/statuses", body);
    const going = await report(one, { state: "in_progress" });
    expect(going.status).toBe(201);
    expect(status(going)).toMatchObject({
      deploymentId: one,
      statusId: 1,
      state: "in_progress",
      environment: "qa",
      description: "",
      targetUrl: "",
      logUrl: "",
    });
    const done = await report(one, {
      state: "success",
      logUrl: "https://ci.example/1",
      environmentUrl: "https://qa.example",
      description: "Deployed",
    });
    expect(status(done)).toMatchObject({
      state: "success",
      logUrl: "https://ci.example/1",
      targetUrl: "https://ci.example/1",
      environmentUrl: "https://qa.example",
    });
    expect(
      deployment(
        await as(stub, STRANGER, "GET", "/deployments/" + String(one)),
      ),
    ).toMatchObject({
      state: "success",
      said: { accountId: OWNER, ownerId: null },
      environmentUrl: "https://qa.example",
      statusDescription: "Deployed",
      logUrl: "https://ci.example/1",
    });

    const two = await deploy();
    await report(two, { state: "success" });
    const first = deployment(
      await as(stub, OWNER, "GET", "/deployments/" + String(one)),
    );
    // Its log is still its own: what it did is what someone looks for once another replaced it.
    expect(first).toMatchObject({
      state: "inactive",
      environmentUrl: "https://qa.example",
      logUrl: "https://ci.example/1",
    });
    const history = await as(
      stub,
      STRANGER,
      "GET",
      "/deployments/" + String(one) + "/statuses",
    );
    expect(
      (history.body as { items: Deployments.StatusVal[] }).items.map(
        (s) => s.state,
      ),
    ).toEqual(["inactive", "success", "in_progress"]);
    // The status that replaced it names no log of its own.
    expect(
      (history.body as { items: Deployments.StatusVal[] }).items.map(
        (s) => s.logUrl,
      ),
    ).toEqual(["", "https://ci.example/1", ""]);
    expect(
      status(
        await as(
          stub,
          STRANGER,
          "GET",
          "/deployments/" + String(one) + "/statuses/1",
        ),
      ).state,
    ).toBe("in_progress");

    // auto_inactive false leaves the earlier one; a status naming another environment moves it.
    const three = await deploy();
    await report(three, { state: "success", autoInactive: false });
    expect(
      deployment(await as(stub, OWNER, "GET", "/deployments/" + String(two)))
        .state,
    ).toBe("success");
    await report(three, { state: "success", environment: "qa-2" });
    expect(
      deployment(await as(stub, OWNER, "GET", "/deployments/" + String(three))),
    ).toMatchObject({ environment: "qa-2", originalEnvironment: "qa" });
    // The status's description is at most 140 characters.
    expect(
      (await report(three, { state: "error", description: "x".repeat(141) }))
        .status,
    ).toBe(422);
    // Its addresses become links, so only http and https are taken, or "" for none.
    for (const field of ["targetUrl", "logUrl", "environmentUrl"]) {
      for (const url of ["javascript:alert(1)", "data:text/html,x", "/run/1"])
        expect(
          (await report(three, { state: "error", [field]: url })).status,
        ).toBe(422);
      for (const url of ["https://example.com/run/1", ""])
        expect(
          (await report(three, { state: "error", [field]: url })).status,
        ).toBe(201);
    }
    expect((await report(99, { state: "error" })).status).toBe(404);
    expect((await report(one, { state: "done" })).status).toBe(400);
  });

  it("deletes only an inactive deployment, or its environment's only one", async () => {
    const f = fakes();
    const stub = await repo(nextRepo++, f);
    const deploy = async (): Promise<number> =>
      deployment(
        await as(stub, OWNER, "POST", "/deployments", {
          ref: "main",
          requiredContexts: [],
        }),
      ).deploymentId;
    const one = await deploy();
    await as(stub, OWNER, "POST", "/deployments/1/statuses", {
      state: "success",
    });
    const two = await deploy();
    // Its own success, without auto_inactive, leaves the first active beside it.
    await as(stub, OWNER, "POST", "/deployments/2/statuses", {
      state: "success",
      autoInactive: false,
    });
    const refused = await as(
      stub,
      OWNER,
      "DELETE",
      "/deployments/" + String(one),
    );
    expect(refused.status).toBe(422);
    await as(stub, OWNER, "POST", "/deployments/1/statuses", {
      state: "inactive",
    });
    expect(
      (await as(stub, OWNER, "DELETE", "/deployments/" + String(one))).status,
    ).toBe(204);
    expect(
      (await as(stub, OWNER, "GET", "/deployments/" + String(one))).status,
    ).toBe(404);
    // Now the only one in production: deleted though it's active.
    expect(
      (await as(stub, OWNER, "DELETE", "/deployments/" + String(two))).status,
    ).toBe(204);
  });

  it("puts and deletes environments as an administrator, and refuses a rule it can't keep", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]));
    const stub = await repo(nextRepo++, f);
    const made = await as(
      stub,
      OWNER,
      "PUT",
      "/environments/staging%2Feu",
      NO_RULES,
    );
    expect(made.status).toBe(200);
    expect(made.body).toMatchObject({ name: "staging/eu" });
    expect(
      (await as(stub, STRANGER, "GET", "/environments/STAGING%2FEU")).body,
    ).toMatchObject({ name: "staging/eu" });
    expect(
      (
        await as(stub, OWNER, "PUT", "/environments/x", {
          ...NO_RULES,
          waitMinutes: 43_201,
        })
      ).status,
    ).toBe(422);
    expect(
      (await as(stub, MEMBER, "PUT", "/environments/y", NO_RULES)).status,
    ).toBe(403);
    expect(
      (await as(stub, MEMBER, "DELETE", "/environments/staging%2Feu")).status,
    ).toBe(403);
    expect(
      (await as(stub, OWNER, "DELETE", "/environments/staging%2Feu")).status,
    ).toBe(204);
    expect(
      (await as(stub, OWNER, "GET", "/environments/staging%2Feu")).status,
    ).toBe(404);
  });

  it("lets a writer deploy and a reader read; a stranger reads a public repository's", async () => {
    const f = fakes(
      new Map([
        [MEMBER, "write"],
        [STRANGER, "read"],
      ]),
    );
    const stub = await repo(nextRepo++, f);
    const made = await as(stub, MEMBER, "POST", "/deployments", {
      ref: "main",
      requiredContexts: [],
    });
    expect(made.status).toBe(201);
    expect(deployment(made).creator.accountId).toBe(MEMBER);
    expect(
      (
        await as(stub, STRANGER, "POST", "/deployments", {
          ref: "main",
          requiredContexts: [],
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await as(stub, STRANGER, "POST", "/deployments/1/statuses", {
          state: "success",
        })
      ).status,
    ).toBe(403);
    expect((await call(stub, null, "GET", "/deployments")).status).toBe(200);
  });
});

describe("the environments' count (migrations/deployments/0003)", () => {
  it("counts the environments there are when it's applied, then keeps the count as they're made and deleted", async () => {
    const stub = await repo(nextRepo++, fakes());
    for (const name of ["a", "b", "c"])
      await as(stub, OWNER, "PUT", "/environments/" + name, NO_RULES);
    const total = async (): Promise<unknown> =>
      (
        (await as(stub, OWNER, "GET", "/environments?limit=1")).body as {
          total: number;
        }
      ).total;
    const counted = (): Promise<number> =>
      sqlOf(
        stub,
        (sql) =>
          sql
            .exec<{ n: number }>("SELECT count(*) AS n FROM environments")
            .one().n,
      );
    // As it stood at 0002: no count kept, and an environment made and one deleted meanwhile.
    await sqlOf(stub, (sql) => {
      sql.exec("DROP TRIGGER environment_count_ai");
      sql.exec("DROP TRIGGER environment_count_ad");
      sql.exec("DROP TABLE environment_count");
      sql.exec("DROP INDEX deployments_ref");
      sql.exec("DROP INDEX deployments_task");
    });
    await as(stub, OWNER, "PUT", "/environments/d", NO_RULES);
    await as(stub, OWNER, "DELETE", "/environments/a");
    await sqlOf(stub, (sql) => {
      sql.exec(environmentCount);
    });
    expect(await total()).toBe(3);
    expect(await counted()).toBe(3);
    // Made by a deployment, by PUT, and deleted: each counted as it happens.
    await as(stub, OWNER, "POST", "/deployments", {
      ref: "main",
      requiredContexts: [],
    });
    await as(stub, OWNER, "PUT", "/environments/e", NO_RULES);
    await as(stub, OWNER, "DELETE", "/environments/b");
    // A PUT of one that's there makes none.
    await as(stub, OWNER, "PUT", "/environments/c", NO_RULES);
    expect(await total()).toBe(4);
    expect(await counted()).toBe(4);
  });
});

describe("a replaced deployment's log (migrations/deployments/0004)", () => {
  it("reads back the log each deployment replaced before it had, and changes no other", async () => {
    const stub = await repo(nextRepo++, fakes());
    const deploy = async (...statuses: readonly object[]): Promise<number> => {
      const { deploymentId } = deployment(
        await as(stub, OWNER, "POST", "/deployments", {
          ref: "main",
          requiredContexts: [],
        }),
      );
      for (const s of statuses)
        expect(
          (
            await as(
              stub,
              OWNER,
              "POST",
              "/deployments/" + String(deploymentId) + "/statuses",
              s,
            )
          ).status,
        ).toBe(201);
      return deploymentId;
    };
    const log = "https://ci.example/";
    const replaced = await deploy({ state: "success", logUrl: log + "1" });
    // Its success named no log, so it had none to lose.
    const unlogged = await deploy(
      { state: "in_progress", logUrl: log + "2" },
      { state: "success" },
    );
    const failed = await deploy({ state: "failure" });
    const live = await deploy({ state: "success", logUrl: log + "4" });
    // As it stood at 0003: a replaced deployment kept its newest status's log, which was none.
    await sqlOf(stub, (sql) => {
      sql.exec("UPDATE deployments SET log_url = '' WHERE state = 'inactive'");
      sql.exec(replacedLogs);
    });
    const logs = await Promise.all(
      [replaced, unlogged, failed, live].map(
        async (id) =>
          deployment(await as(stub, OWNER, "GET", "/deployments/" + String(id)))
            .logUrl,
      ),
    );
    expect(logs).toEqual([log + "1", "", "", log + "4"]);
  });
});

describe("what the deployments routes cost", () => {
  /**
   * `size` deployments of main to production, each made a success, so each marked the one before
   * inactive; and `size` more environments, made by PUT.
   */
  async function world(size: number): Promise<Stub> {
    const stub = await repo(nextRepo++, fakes());
    for (let i = 1; i <= size; i++)
      await as(stub, OWNER, "PUT", "/environments/e" + String(i), NO_RULES);
    for (let i = 1; i <= size; i++) {
      await as(stub, OWNER, "POST", "/deployments", {
        ref: "main",
        requiredContexts: [],
      });
      await as(stub, OWNER, "POST", "/deployments/" + String(i) + "/statuses", {
        state: "success",
      });
    }
    return stub;
  }

  /** What each use cost, by name, at one size. */
  async function measured(size: number): Promise<Map<string, Use>> {
    const stub = await world(size);
    const out = new Map<string, Use>();
    const at = async (
      name: string,
      route: string,
      items: number,
      method: string,
      path: string,
      body?: unknown,
    ) => {
      let status = 0;
      const used = await rowsOf(stub, async () => {
        status = (await as(stub, OWNER, method, path, body)).status;
      });
      out.set(name, { route, items, status, ...used });
    };
    const next = String(size + 1);
    await at("deploy", "POST /deployments", 0, "POST", "/deployments", {
      ref: "main",
      requiredContexts: [],
    });
    // Its success marks the one before it inactive, however many came before.
    await at(
      "a success",
      "POST /deployments/:deploymentId(\\d+)/statuses",
      0,
      "POST",
      "/deployments/" + next + "/statuses",
      { state: "success" },
    );
    const page = Math.min(size + 1, 100);
    await at(
      "a page",
      "GET /deployments",
      page,
      "GET",
      "/deployments?limit=100",
    );
    await at(
      "a numbered page",
      "GET /deployments",
      size,
      "GET",
      "/deployments?limit=1&skip=" + String(size - 1),
    );
    await at(
      "an environment's page",
      "GET /deployments",
      Math.min(size + 1, 10),
      "GET",
      "/deployments?environment=production&limit=10",
    );
    // A filter no deployment matches reads its own index's empty range, however many there are.
    await at(
      "a ref's page",
      "GET /deployments",
      0,
      "GET",
      "/deployments?ref=dev&limit=10",
    );
    await at(
      "a task's page",
      "GET /deployments",
      0,
      "GET",
      "/deployments?task=migrate&limit=10",
    );
    await at(
      "a ref's page in an environment",
      "GET /deployments",
      0,
      "GET",
      "/deployments?ref=dev&environment=production&limit=10",
    );
    await at(
      "a deployment",
      "GET /deployments/:deploymentId(\\d+)",
      0,
      "GET",
      "/deployments/" + next,
    );
    await at(
      "its statuses",
      "GET /deployments/:deploymentId(\\d+)/statuses",
      2,
      "GET",
      "/deployments/1/statuses?limit=100",
    );
    // Production and the world's own, each shown.
    await at(
      "environments",
      "GET /environments",
      size + 1,
      "GET",
      "/environments?limit=100",
    );
    // One shown: its total is kept, not counted.
    await at(
      "an environment's page of one",
      "GET /environments",
      1,
      "GET",
      "/environments?limit=1",
    );
    await at(
      "an environment",
      "GET /environments/:name",
      0,
      "GET",
      "/environments/production",
    );
    await at(
      "an environment made",
      "PUT /environments/:name",
      0,
      "PUT",
      "/environments/staging",
      NO_RULES,
    );
    await at(
      "an environment deleted",
      "DELETE /environments/:name",
      0,
      "DELETE",
      "/environments/staging",
    );
    // The first, inactive since the second's success: its two statuses go with it.
    await at(
      "a delete",
      "DELETE /deployments/:deploymentId(\\d+)",
      2,
      "DELETE",
      "/deployments/1",
    );
    for (let i = 0; i < size; i++)
      await as(stub, OWNER, "POST", "/deployments/2/statuses", {
        state: "in_progress",
      });
    await as(stub, OWNER, "POST", "/deployments/2/statuses", {
      state: "inactive",
    });
    await at(
      "a delete with many statuses",
      "DELETE /deployments/:deploymentId(\\d+)",
      size + 3,
      "DELETE",
      "/deployments/2",
    );
    return out;
  }

  it("holds each within what it declares, and growing only by the items it counts", async () => {
    const small = await measured(3);
    const large = await measured(60);
    expect(
      overDeclared(
        OBJECT_ROUTES["RepoDomain"] ?? [],
        OBJECT_ROWS["RepoDomain"]?.request ?? { read: 0, written: 0 },
        small,
        large,
      ),
    ).toEqual([]);
  });
});
