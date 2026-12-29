// can()'s narrowing, as ported from the gateway's auth/can.ts: ref scopes from the Tenant's grants, a
// token; an agent's ended work; review and merge-queue refs; branch protection;
// path grants; and an agent's standing (grant-stale, ended). Each case runs can() inside a constructed
// Repo DO with a fake Tenant whose answer the case sets.
import { actOf } from "./fixtures/acts.ts";
import * as Acts from "../src/acts/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { unusedForks } from "./fixtures/forks-port.ts";
import { env } from "cloudflare:workers";
import { reads } from "@githost/directory/d1";
import type {
  DurableObjectState,
  DurableObjectStub,
  SqlStorage,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type {
  Claims,
  Principal as ClaimsPrincipal,
  Token as ClaimsToken,
} from "@githost/lib/claims";
import { AGENT_IDS } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import { roleOnce } from "../src/git/git-receive.ts";
import * as Rules from "./fixtures/rules.ts";
import { MIGRATED } from "../src/protection/protection.ts";
import type * as Protection from "../src/protection/protection.ts";
import { type Action, ACTIONS } from "../src/repo/actions.ts";
import {
  allows,
  can,
  canStill,
  type Answer,
  type Params,
} from "../src/repo/can.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { guideReaderOf } from "../src/starts/starts-http.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { NO_JOBS } from "./fixtures/jobs-fake.ts";
import { NO_PLANNER } from "./fixtures/planner-fake.ts";
import { NO_BEACON } from "./fixtures/beacon-fake.ts";
import { NO_CROSS_REFS, NO_PROJECTS } from "./fixtures/cross-refs-fake.ts";
import { NO_WEBHOOKS } from "./fixtures/webhooks-fake.ts";

const OWNER = 11;
const PERSON = 22;
const AGENT = 33;
const AGENT_OWNER = 44;

/** What a case expects back: the role and bypass, or the refusal's status and type. */
type Outcome =
  | { readonly ok: true; readonly role: string; readonly bypass: string | null }
  | { readonly ok: false; readonly status: number; readonly type: string };

interface Case {
  readonly claims: Claims | undefined;
  readonly action: Action;
  readonly params?: Params;
  readonly reach?: Partial<Reach.RoleAnswer>;
  readonly rules?: readonly Protection.Rule[];
  readonly patterns?: readonly string[];
  /** What the act that armed queued work recorded of its credential; whole where it says nothing. */
  readonly armed?: Partial<Acts.Credential>;
  /** What the home answers of the agent: stopped, ended, or begun again; null: it doesn't know it. */
  readonly home?: Partial<Reach.StandingAnswer> | null;
  /** Sets the repository up before the decision, and answers whose claims it's made for: a job's. */
  readonly seed?: (sql: SqlStorage) => Claims;
  /** Told can()'s whole answer, for what an outcome leaves out. */
  readonly tell?: (answer: Answer) => void;
  /** Told the code of a refusal, and what it says the action would have taken. */
  readonly refusedAs?:
    | ((code: string | undefined, accepted: string | undefined) => void)
    | undefined;
  /** Told the refusal's words. */
  readonly refusedSaying?: ((message: string) => void) | undefined;
  /** The repository is the wiki (id 2) of this one (program#395): its roles are the parent's. */
  readonly wikiOf?: number | undefined;
}

const person = (id: number, token: ClaimsToken | null = null): Claims => ({
  kind: "user",
  id,
  login: "u" + String(id),
  owner: null,
  chain: [],
  token,
  grantVersion: null,
  credential: { kind: "signed-in" },
  session: null,
});

/** An agent's seal, with the token it was made with, if one: what it may do where is its role's to say. */
const agent = (
  owner: number = AGENT_OWNER,
  grantVersion: number | null = 1,
  token: ClaimsToken | null = null,
): ClaimsPrincipal => ({
  kind: "agent",
  id: AGENT,
  login: "builder-7",
  owner,
  chain: [owner],
  token,
  credential: { kind: "token", id: "t-agent", expiresAt: null },
  grantVersion,
  session: null,
});

/** A fine-grained token, writing contents everywhere unless said otherwise. */
const limited = (over: Partial<ClaimsToken> = {}): ClaimsToken => ({
  id: "t",
  scopes: { contents: "write" },
  repos: "all",
  refs: null,
  paths: null,
  expiresAt: null,
  agentsOrg: null,
  ...over,
});

/** The same agent, on a token narrowed to `over`. */
const agentOn = (over: Partial<ClaimsToken>): ClaimsPrincipal =>
  agent(AGENT_OWNER, 1, limited(over));

const writer: Partial<Reach.RoleAnswer> = { role: "write" };

let n = 0;

/** What each `/reach/role` of the last decision asked: about which repository, for which asker. */
const asked: { repoId: number; asker: number | undefined }[] = [];

/** A fresh repository, then can() inside it with the case's Tenant answer and protection rows. */
async function decide(c: Case): Promise<Outcome> {
  return (await decideCounted(c, "can")).outcome;
}

/** The Tenant calls a decision made: `/reach/role` at the owner's, `/reach/standings` at a home. */
interface Counted {
  readonly outcome: Outcome;
  readonly role: number;
  readonly standings: number[];
}

/**
 * decide(), by can() or allows() (whose outcome's role is "allowed"), counting the Tenant calls.
 * The agent's home answers its standing at `c.reach.version` (0 without one), or doesn't know it.
 */
async function decideCounted(
  c: Case,
  by: "can" | "allows" | "canStill" | "push" | "guide",
  visibility: "public" | "private" | "internal" = "public",
  more: readonly Action[] = [],
): Promise<Counted> {
  const calls = { role: 0, standings: [] as number[] };
  asked.length = 0;
  const name = "can-" + String(n++);
  const stub = env.RepoDomain.getByName(name) as DurableObjectStub<RepoDomain>;
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization: "Bearer " + seal,
      "content-type": "application/json",
    },
    body: JSON.stringify(
      c.wikiOf === undefined
        ? { repoId: 1, ownerId: OWNER, tenantId: OWNER, name, visibility }
        : {
            repoId: 2,
            ownerId: OWNER,
            tenantId: OWNER,
            name: name + ".wiki",
            visibility,
            wikiOf: c.wikiOf,
          },
    ),
  });
  expect(made.status).toBe(201);
  return runInDurableObject(
    stub,
    async (instance: RepoDomain, state: DurableObjectState) => {
      const answer: Reach.RoleAnswer = {
        role: null,
        inside: (c.reach?.role ?? null) !== null,
        epoch: 1,
        refs: [],
        paths: [],
        countsAs: null,
        named: false,
        blocked: false,
        cappedBy: null,
        version: null,
        ended: false,
        stopped: null,
        teams: [],
        shutOut: false,
        org: false,
        ...c.reach,
      };
      const ports: Repo.Ports = {
        beacon: NO_BEACON,
        crossRefs: NO_CROSS_REFS,
        projectFacts: NO_PROJECTS,
        webhooks: NO_WEBHOOKS,
        forks: unusedForks,
        jobs: NO_JOBS,
        planner: NO_PLANNER,
        tenant: {
          role: async (_tenant, q) => {
            calls.role++;
            asked.push({ repoId: q.repoId, asker: q.asker });
            return answer;
          },
          roles: () => Promise.reject(new Error("no roles batch here")),
          standing: async (homeId, accountId) => {
            calls.standings.push(homeId);
            if (c.home === null)
              throw new HttpError({
                status: 404,
                type: "not-found",
                message: "no standing",
              });
            return {
              accountId,
              version: c.reach?.version ?? 0,
              ended: false,
              stopped: null,
              stoppedBy: null,
              resumedAt: null,
              retiredAt: null,
              ...c.home,
            };
          },
          reserve: async () => ({ ok: true, reservationId: "r" }),
          countImages: () => Promise.resolve(),
          chargeCi: () => Promise.resolve(),
          addAgentCi: () => Promise.resolve(),
          places: () => Promise.reject(new Error("no places here")),
          admitCi: () => Promise.resolve({ ok: true as const }),
          settle: async () => {},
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
          approvers: () => Promise.resolve([]),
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
          unlist: async () => {},
        },
        engine: noEngine,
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
          settle: () => Promise.reject(new Error("unused")),
          wikiOf: async () => null,
          markDeleted: async () => {},
          restore: async () => {},
          release: async () => {},
          placeholders: () => Promise.resolve(new Map()),
          codeOwners: async () => ({ owner: null, ids: new Map() }),
          authors: async () => new Map(),
          logins: async () => new Map(),
          move: async () => "moved" as const,
          whoAct: () => Promise.resolve(new Set()),
          peopleOf: () => Promise.resolve([]),
          siteAdmins: () => Promise.resolve({ owner: null, ids: [] }),
          askHearers: () =>
            Promise.resolve({ owner: null, saver: null, people: [] }),
          takenNames: async () => new Set<string>(),
          ids: async () => new Map<string, number>(),
          rename: () => Promise.resolve("renamed" as const),
        },
      };
      (c.patterns ?? []).forEach((pattern, i) => {
        Rules.put(state.storage.sql, pattern, c.rules?.[i] ?? null, OWNER, 1);
      });
      const claims =
        c.seed === undefined ? c.claims : c.seed(state.storage.sql);
      const built = instance.initContext(reads(env.directory));
      if (built === undefined) throw new Error("not constructed");
      const context = { ...built, ports };
      const outcome = async (): Promise<Outcome> => {
        try {
          const ctx = { context, claims, iss: "auth" as const };
          if (by === "canStill") {
            // Queued work acting as the claims' account: no seal, only the act that armed it.
            if (
              c.claims === undefined ||
              (c.claims.kind !== "agent" && c.claims.kind !== "user")
            )
              throw new Error("canStill cases are an agent's or a person's");
            const act = actOf(c.claims.id, c.claims.owner, {
              chain: c.claims.chain,
            });
            const a = await canStill(
              { context, claims: undefined, iss: undefined },
              { ...act, credential: { ...act.credential, ...c.armed } },
              c.action,
              c.params,
            );
            c.tell?.(a);
            return { ok: true, role: a.role, bypass: a.bypass };
          }
          if (by === "guide") {
            // A session's guide read from auth's queue (starts-http guideReaderOf): auth's claim
            // acting for the starter by id, and its owner in the query.
            if (c.claims === undefined || c.claims.kind !== "agent")
              throw new Error("guide cases are an agent's");
            const q = new URLSearchParams({ role: "lead" });
            if (c.claims.owner !== null) q.set("owner", String(c.claims.owner));
            const a = await guideReaderOf(
              {
                context,
                claims: {
                  kind: "service",
                  purpose: "session",
                  acting: { kind: "for", id: c.claims.id },
                },
                iss: "auth",
              },
              new URL("https://repo/starts/guide?" + q.toString()),
            );
            return { ok: true, role: a.role, bypass: a.bypass };
          }
          if (by === "allows") {
            await allows(ctx, c.action, c.params);
            return { ok: true, role: "allowed", bypass: null };
          }
          if (by === "push") {
            // A push asks about each of its refs.
            const once = roleOnce(ctx);
            for (const ref of ["refs/tags/a", "refs/tags/b"])
              await can(once, c.action, push(ref));
            const a = await can(once, c.action, push("refs/tags/c"));
            return { ok: true, role: a.role, bypass: a.bypass };
          }
          const a = await can(ctx, c.action, c.params);
          c.tell?.(a);
          return { ok: true, role: a.role, bypass: a.bypass };
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          c.refusedAs?.(error.code, error.accepted);
          c.refusedSaying?.(error.message);
          return { ok: false, status: error.status, type: error.type ?? "" };
        }
      };
      let last = await outcome();
      // Later requests to the same object, by the same caller (can()): the Tenant calls add up.
      for (const action of more) {
        try {
          const a = await can(
            { context, claims: c.claims, iss: "auth" },
            action,
          );
          last = { ok: true, role: a.role, bypass: a.bypass };
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          last = { ok: false, status: error.status, type: error.type ?? "" };
        }
      }
      return { outcome: last, ...calls };
    },
  );
}

const push = (ref: string, more: Params = {}): Params => ({ ref, ...more });
const refused = (status: number, type: string): Outcome => ({
  ok: false,
  status,
  type,
});

describe("can: a person's push", () => {
  it("isn't taken as stopped when the role answer carries no stop (a person)", async () => {
    expect(
      await decide({
        action: "contents:write",
        claims: person(PERSON),
        params: push("refs/heads/main"),
        reach: { role: "write", stopped: null },
      }),
    ).toEqual({ ok: true, role: "write", bypass: null });
  });
});

describe("can: branch rules are an admin's", () => {
  it("refuses maintain branch protection and rulesets, as GitHub does, while it keeps the repository's settings", async () => {
    const at = (role: "maintain" | "admin", action: Action) =>
      decide({ action, claims: person(PERSON), reach: { role } });
    expect([
      await at("maintain", "rules:admin"),
      await at("maintain", "settings:write"),
      await at("admin", "rules:admin"),
    ]).toEqual([
      { ok: false, status: 403, type: "forbidden" },
      { ok: true, role: "maintain", bypass: null },
      { ok: true, role: "admin", bypass: null },
    ]);
  });
});

describe("can: which refusal it is", () => {
  it("names what's in the way: the role, the token, the branches given, protection, or a reserved ref", async () => {
    const codeOf = async (c: Parameters<typeof decide>[0]) => {
      let code: string | undefined;
      const { ok } = await decide({
        ...c,
        refusedAs: (told) => {
          code = told;
        },
      });
      return ok ? "allowed" : code;
    };
    const narrow: ClaimsToken = {
      id: "t",
      expiresAt: null,
      repos: "all",
      scopes: { contents: "read" },
      refs: null,
      paths: null,
      agentsOrg: null,
    };
    const write = { action: "contents:write" as const, reach: writer };
    const anyone = person(PERSON);
    expect([
      await codeOf({
        ...write,
        claims: anyone,
        reach: { role: "read" },
        params: push("topic"),
      }),
      await codeOf({
        ...write,
        claims: person(PERSON, narrow),
        params: push("topic"),
      }),
      await codeOf({
        ...write,
        claims: anyone,
        reach: {
          role: "write",
          refs: [
            { accountId: PERSON, login: "u22", patterns: ["refs/heads/a/*"] },
          ],
        },
        params: push("refs/heads/b"),
      }),
      await codeOf({
        ...write,
        claims: anyone,
        params: push("main"),
        patterns: ["main"],
      }),
      await codeOf({
        ...write,
        claims: anyone,
        params: push("refs/archive/x"),
      }),
    ]).toEqual([
      "role_required",
      "token_limit",
      "ref_limit",
      "branch_protected",
      "ref_reserved",
    ]);
  });

  it("names what the action takes, in GitHub's X-Accepted-GitHub-Permissions, when a token lacks it, and only then", async () => {
    const acceptedOf = async (c: Parameters<typeof decide>[0]) => {
      let told: [string | undefined, string | undefined] | undefined;
      await decide({
        ...c,
        refusedAs: (code, accepted) => {
          told = [code, accepted];
        },
      });
      return told;
    };
    const reader: ClaimsToken = {
      id: "t",
      expiresAt: null,
      repos: "all",
      scopes: { contents: "read", issues: "write" },
      refs: null,
      paths: null,
      agentsOrg: null,
    };
    expect([
      await acceptedOf({
        action: "contents:write",
        reach: writer,
        claims: person(PERSON, reader),
        params: push("topic"),
      }),
      await acceptedOf({
        action: "contents:write",
        reach: { role: "read" },
        claims: person(PERSON),
        params: push("topic"),
      }),
      // Where either of two would do, it names both.
      await acceptedOf({
        action: "pulls:comment",
        reach: writer,
        claims: person(PERSON, { ...reader, scopes: { contents: "write" } }),
      }),
      await acceptedOf({
        action: "labels:triage",
        reach: writer,
        claims: person(PERSON, { ...reader, scopes: { contents: "write" } }),
      }),
    ]).toEqual([
      ["token_limit", "contents=write"],
      ["role_required", undefined],
      ["token_limit", "pull_requests=write; issues=write"],
      ["token_limit", "issues=write; pull_requests=write"],
    ]);
  });
});

describe("can: workflows", () => {
  const PATHS = [
    ".github/workflows/x.yml",
    ".githost/workflows/x.yml",
    ".githost/register.ts",
    ".githost/config",
  ];
  /** What each path takes: GitHub's header value. */
  const TAKES = [
    "workflows=write",
    "workflows=write",
    "workflows=write",
    "administration=write",
  ];
  /** What can()'s path gate answers for each path, as [ok, code, accepted]. */
  const gated = async (claims: Claims) => {
    let told: Answer | undefined;
    await decide({
      claims,
      action: "contents:write",
      params: push("topic"),
      reach: writer,
      tell: (a) => {
        told = a;
      },
    });
    if (told === undefined) throw new Error("refused outright");
    const gate = told.paths;
    return [
      gate.check(["src/a.ts"], true).ok,
      ...PATHS.map((p) => {
        const r = gate.check([p], true);
        return r.ok ? "ok" : [r.code, r.accepted];
      }),
    ];
  };
  const token = (scopes: ClaimsToken["scopes"]): ClaimsToken => ({
    id: "t",
    expiresAt: null,
    repos: "all",
    scopes,
    refs: null,
    paths: null,
    agentsOrg: null,
  });

  it("holds a token with contents: write alone, an agent's too, off every workflow, the hooks and the repository's config", async () => {
    const refusedAs = (code: string) => [
      true,
      ...TAKES.map((accepted) => [code, accepted]),
    ];
    expect(await gated(person(PERSON, token({ contents: "write" })))).toEqual(
      refusedAs("token_limit"),
    );
    expect(await gated(agentOn({}))).toEqual(refusedAs("token_limit"));
  });

  it("lets each through with its permission, and a full credential, a person's or an agent's, writes them all", async () => {
    const free = [true, ...PATHS.map(() => "ok")];
    const both: ClaimsToken["scopes"] = {
      contents: "write",
      workflows: "write",
      administration: "write",
    };
    expect(await gated(person(PERSON, token(both)))).toEqual(free);
    expect(await gated(agentOn({ scopes: both }))).toEqual(free);
    // Workflows without administration: the config alone is refused.
    expect(
      await gated(
        person(PERSON, token({ contents: "write", workflows: "write" })),
      ),
    ).toEqual([
      true,
      "ok",
      "ok",
      "ok",
      ["token_limit", "administration=write"],
    ]);
    expect(await gated(person(PERSON))).toEqual(free);
    expect(await gated(agent())).toEqual(free);
  });
});

describe("can: ref scopes", () => {
  it("narrows a writer to its collaborator grant's patterns, as the Tenant answers them", async () => {
    const reach = {
      role: "write" as const,
      refs: [
        { accountId: PERSON, login: "u22", patterns: ["refs/heads/agent/*"] },
      ],
    };
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("refs/heads/main"),
        reach,
      }),
    ).toEqual(refused(403, "forbidden"));
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("refs/heads/agent/x"),
        reach,
      }),
    ).toEqual({ ok: true, role: "write", bypass: null });
  });

  it("narrows by a token's refs, an agent's token's too", async () => {
    const token: ClaimsToken = {
      id: "t",
      scopes: { contents: "write" },
      repos: "all",
      refs: ["release/*"],
      paths: null,
      expiresAt: null,
      agentsOrg: null,
    };
    expect(
      await decide({
        claims: person(PERSON, token),
        action: "contents:write",
        params: push("main"),
        reach: writer,
      }),
    ).toEqual(refused(403, "forbidden"));
    expect(
      await decide({
        claims: person(PERSON, token),
        action: "contents:write",
        params: push("release/1"),
        reach: writer,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await decide({
        claims: agentOn({ refs: ["refs/heads/b7/*"] }),
        action: "contents:write",
        params: push("main"),
        reach: { ...writer, version: 1 },
      }),
    ).toEqual(refused(403, "forbidden"));
  });

  it("lets any writer propose under refs/for/, and no one write refs/reviews/", async () => {
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("refs/for/main"),
        reach: writer,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await decide({
        claims: person(OWNER),
        action: "contents:write",
        params: push("refs/reviews/1/head"),
      }),
    ).toEqual(refused(403, "forbidden"));
  });
});

describe("can: a codespace's keep, once its person's access ended", () => {
  const REF = "refs/heads/ended/u22/harbor-3/20261221T000000Z";
  /** The seal auth's keep credential gets through git's front (credential-ops.ts verifyKeepToken). */
  const keep = (
    repos: readonly number[] | "all" = "all",
    /** Its codespace's repository: this one (1), or another. */
    repo = 1,
  ): ClaimsPrincipal => ({
    kind: "user",
    id: PERSON,
    login: "u" + String(PERSON),
    owner: null,
    chain: [],
    token: {
      id: "keep:k-1",
      scopes: { contents: "write" },
      repos,
      refs: [REF, REF + "-*"],
      paths: null,
      expiresAt: null,
      agentsOrg: null,
    },
    grantVersion: null,
    credential: { kind: "keep", codespace: "cs-1", repo },
    session: null,
  });
  /** What saves a retired agent's work in its person's codespace: no repository is its own. */
  const retired = (): ClaimsPrincipal => ({
    ...keep(),
    credential: {
      kind: "keep",
      codespace: "cs-1",
      repo: null,
      agent: "u22/fixer",
    },
  });
  const at = (
    action: Action,
    params: Params,
    claims: Claims = keep(),
    reach?: Partial<Reach.RoleAnswer>,
  ): Promise<Outcome> =>
    decideCounted(
      { claims, action, params, ...(reach === undefined ? {} : { reach }) },
      "can",
      "private",
    ).then((c) => c.outcome);

  it("creates refs under its one ref in its repository, with no role there", async () => {
    expect(await at("contents:write", push(REF, { create: true }))).toEqual({
      ok: true,
      role: "write",
      bypass: null,
    });
    expect(
      await at("contents:write", push(REF + "-agent-a", { create: true })),
    ).toMatchObject({ ok: true });
    // receive-pack's coarse check, which names each ref next.
    expect(await at("contents:write", {})).toMatchObject({ ok: true });
  });

  it("does nothing else: no update or delete, no other ref, no read, nothing elsewhere", async () => {
    for (const params of [
      push(REF),
      push(REF, { create: true, delete: true }),
      push(REF, { force: true }),
      push("refs/heads/ended/u22/harbor-3/20261221T000001Z", { create: true }),
      push("refs/heads/ended/u22/20261221T0000Z", { create: true }),
      push("refs/heads/main", { create: true }),
      push(REF + "x", { create: true }),
    ])
      expect(
        await at("contents:write", params),
        JSON.stringify(params),
      ).toMatchObject({ ok: false });
    for (const action of [
      "contents:read",
      "issues:write",
      "pulls:write",
      "metadata:read",
    ] as const)
      expect(await at(action, {}), action).toMatchObject({ ok: false });
    // A token held to another repository, whatever the ref.
    expect(
      await at("contents:write", push(REF, { create: true }), keep([999])),
    ).toMatchObject({ ok: false, status: 404 });
  });

  it("creates them in another repository a clone of which its codespace held, only where its person may still write", async () => {
    const other = keep("all", 2);
    expect(
      await at("contents:write", push(REF, { create: true }), other, writer),
    ).toMatchObject({ ok: true, role: "write" });
    expect(await at("contents:write", {}, other, writer)).toMatchObject({
      ok: true,
    });
    // Reading it, or only reading: nothing.
    expect(
      await at("contents:write", push(REF, { create: true }), other, {
        role: "read",
      }),
    ).toMatchObject({ ok: false });
    expect(
      await at("contents:write", push(REF, { create: true }), other),
    ).toMatchObject({ ok: false });
    // Even writing there, no more than in its own.
    for (const params of [push(REF), push("refs/heads/main", { create: true })])
      expect(
        await at("contents:write", params, other, writer),
        JSON.stringify(params),
      ).toMatchObject({ ok: false });
    expect(await at("contents:read", {}, other, writer)).toMatchObject({
      ok: false,
    });
  });

  it("saves a retired agent's work only where its person may push now, in every repository", async () => {
    // The codespace's own repository too, where the keep above needs no role.
    expect(
      await at("contents:write", push(REF, { create: true }), retired()),
    ).toMatchObject({ ok: false });
    expect(await at("contents:write", {}, retired())).toMatchObject({
      ok: false,
    });
    expect(
      await at("contents:write", push(REF, { create: true }), retired(), {
        role: "read",
      }),
    ).toMatchObject({ ok: false });
    expect(
      await at(
        "contents:write",
        push(REF, { create: true }),
        retired(),
        writer,
      ),
    ).toMatchObject({ ok: true, role: "write" });
    for (const params of [
      push(REF),
      push(REF, { create: true, delete: true }),
      push("refs/heads/main", { create: true }),
      push("refs/heads/ended/u22/other/20261221T000000Z", { create: true }),
    ])
      expect(
        await at("contents:write", params, retired(), writer),
        JSON.stringify(params),
      ).toMatchObject({ ok: false });
    for (const action of ["contents:read", "metadata:read"] as const)
      expect(await at(action, {}, retired(), writer), action).toMatchObject({
        ok: false,
      });
  });
});

describe("can: an agent's ended work", () => {
  const scoped = agentOn({ refs: ["refs/heads/b7/*"] });
  const reach = { ...writer, version: 1 };
  it("creates its own ended ref outside its ref scope, never updates or another's", async () => {
    // The branches its role here is kept to.
    const kept = {
      ...reach,
      refs: [
        { accountId: AGENT, login: "builder-7", patterns: ["refs/heads/b7/*"] },
      ],
    };
    expect(
      await decide({
        claims: agent(),
        action: "contents:write",
        params: push("refs/heads/ended/builder-7/20261213T2315Z", {
          create: true,
        }),
        reach: kept,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await decide({
        claims: agent(),
        action: "contents:write",
        params: push("refs/heads/ended/builder-7/20261213T2315Z"),
        reach: kept,
      }),
    ).toEqual(refused(403, "forbidden"));
    expect(
      await decide({
        claims: agent(),
        action: "contents:write",
        params: push("refs/heads/ended/other/20261213T2315Z", { create: true }),
        reach: kept,
      }),
    ).toEqual(refused(403, "forbidden"));
  });

  it("creates one more for each other worktree or clone of the repository, named for its folder (githost#989)", async () => {
    const at = "refs/heads/ended/builder-7/20261213T231507Z";
    const answer = (ref: string, how: Parameters<typeof push>[1]) =>
      decide({
        claims: agent(),
        action: "contents:write",
        params: push(ref, how),
        reach,
      });
    for (const ref of [
      at,
      at + "-gh-fix",
      at + "-gh_fix-2",
      at + "-",
      at + "--2",
    ])
      expect(await answer(ref, { create: true }), ref).toMatchObject({
        ok: true,
      });
    for (const ref of [
      at + "/x",
      at + "-gh/fix",
      at + "x",
      at + "-gh.fix",
      "refs/heads/ended/builder-7/gh-fix",
      "refs/heads/ended/other/20261213T231507Z-gh-fix",
    ])
      expect(await answer(ref, { create: true }), ref).toEqual(
        refused(403, "forbidden"),
      );
    for (const how of [{}, { force: true }, { delete: true }])
      expect(await answer(at + "-gh-fix", how), JSON.stringify(how)).toEqual(
        refused(403, "forbidden"),
      );
  });

  it("is an administrator's to update, force or delete, audited, and still no one's to make for another", async () => {
    const skipped: (readonly string[])[] = [];
    const tell = (a: Answer) => {
      skipped.push(a.skipped);
    };
    const asAdmin = { ...reach, role: "admin" as const };
    const ref = "refs/heads/ended/other/20261213T2315Z";
    for (const how of [{}, { force: true }, { delete: true }])
      expect(
        await decide({
          claims: agent(),
          action: "contents:write",
          params: push(ref, how),
          reach: asAdmin,
          tell,
        }),
        JSON.stringify(how),
      ).toEqual({ ok: true, role: "admin", bypass: "refs/heads/ended/*" });
    expect(skipped).toEqual([["ended_work"], ["ended_work"], ["ended_work"]]);
    // Its token's ref limits hold there, as on any branch.
    expect(
      await decide({
        claims: scoped,
        action: "contents:write",
        params: push(ref, { delete: true }),
        reach: asAdmin,
      }),
    ).toEqual(refused(403, "forbidden"));
    // Making another's ended work stays refused, admin or not.
    expect(
      await decide({
        claims: agent(),
        action: "contents:write",
        params: push(ref, { create: true }),
        reach: asAdmin,
      }),
    ).toEqual(refused(403, "forbidden"));
    // A writer, and the agent whose ended work it is, still may only add.
    for (const who of [
      { claims: agent(), ref },
      {
        claims: scoped,
        ref: "refs/heads/ended/builder-7/20261213T2315Z",
      },
    ])
      for (const how of [{}, { force: true }, { delete: true }])
        expect(
          await decide({
            claims: who.claims,
            action: "contents:write",
            params: push(who.ref, how),
            reach,
          }),
        ).toEqual(refused(403, "forbidden"));
  });

  it("is no person's to make, update or delete, unless an administrator updates or deletes it", async () => {
    const ref = "refs/heads/ended/builder-7/20261213T2315Z";
    for (const how of [{ create: true }, {}, { force: true }, { delete: true }])
      expect(
        await decide({
          claims: person(PERSON),
          action: "contents:write",
          params: push(ref, how),
          reach: writer,
        }),
        JSON.stringify(how),
      ).toEqual(refused(403, "forbidden"));
    const skipped: (readonly string[])[] = [];
    const tell = (a: Answer) => {
      skipped.push(a.skipped);
    };
    const asAdmin = { ...writer, role: "admin" as const };
    for (const how of [{}, { force: true }, { delete: true }])
      expect(
        await decide({
          claims: person(PERSON),
          action: "contents:write",
          params: push(ref, how),
          reach: asAdmin,
          tell,
        }),
        JSON.stringify(how),
      ).toEqual({ ok: true, role: "admin", bypass: "refs/heads/ended/*" });
    expect(skipped).toEqual([["ended_work"], ["ended_work"], ["ended_work"]]);
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push(ref, { create: true }),
        reach: asAdmin,
      }),
    ).toEqual(refused(403, "forbidden"));
  });
});

const isAction = (a: string): a is Action => Object.hasOwn(ACTIONS, a);

describe("can: a stopped agent", () => {
  const stopped = { ...agent(), stopped: { at: 1, by: "mona" } };
  const reach = { ...writer, version: 1 };
  const ask = (action: Action, params: Params = {}) =>
    decide({ claims: stopped, action, params, reach });
  it("reads nothing, and saves its work to its own new ended/ branch", async () => {
    expect(await ask("contents:read")).toEqual(refused(403, "agent-stopped"));
    expect(await ask("issues:read")).toEqual(refused(403, "agent-stopped"));
    // Receive-pack's advertisement and a push's start name no ref yet, and each ref is asked next.
    expect(await ask("contents:write", { namesRefs: true })).toMatchObject({
      ok: true,
    });
    // Anything else that names none isn't a save: the kept tips, a wiki, an import.
    expect(await ask("contents:write")).toEqual(refused(403, "agent-stopped"));
    expect(
      await ask(
        "contents:write",
        push("refs/heads/ended/builder-7/20261213T2315Z", { create: true }),
      ),
    ).toMatchObject({ ok: true });
  });
  it("reads nothing public either, with a token that leaves the repository out or lacks the permission", async () => {
    const limited = (
      token: Partial<NonNullable<ClaimsPrincipal["token"]>>,
      claims: ClaimsPrincipal = stopped,
    ) =>
      decide({
        claims: {
          ...claims,
          token: {
            id: "t",
            scopes: { contents: "read" },
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
            ...token,
          },
        },
        action: "contents:read",
        reach,
      });
    const no = refused(403, "agent-stopped");
    for (const token of [
      { repos: [999] },
      { scopes: { issues: "read" } },
    ] as const) {
      expect(await limited(token)).toEqual(no);
      expect(await limited(token, agent())).toMatchObject({ ok: true });
    }
  });
  it("does nothing else, whatever its role: no push, proposal, comment, review or merge", async () => {
    for (const ref of [
      "refs/heads/topic",
      "refs/tags/v1",
      "refs/for/main",
      "refs/heads/ended/other/20261213T2315Z",
    ])
      expect(
        await ask("contents:write", push(ref, { create: true })),
        ref,
      ).toEqual(
        // Another agent's saved work is closed to every agent, stopped or not.
        refused(
          403,
          ref.startsWith("refs/heads/ended/") ? "forbidden" : "agent-stopped",
        ),
      );
    const writes = Object.keys(ACTIONS)
      .filter(isAction)
      .filter((a) => !a.endsWith(":read") && a !== "contents:write");
    expect(writes.length).toBeGreaterThan(5);
    for (const action of writes)
      expect(
        await decide({
          claims: stopped,
          action,
          reach: { ...reach, role: "admin" },
        }),
        action,
      ).toEqual(refused(403, "agent-stopped"));
  });
});

describe("can: a job an agent's run started", () => {
  const AGENT_ID = AGENT_IDS + 33;
  const STARTED = 1000;
  /** A running job of repository 1's run 1, set going by `by` at STARTED. */
  const decideJob = async (
    by: Repo.Actor,
    action: Action,
    home: Partial<Reach.StandingAnswer> | undefined,
    how: "can" | "push" = "can",
    event = "push",
  ): Promise<Counted> => {
    return await decideCounted(
      {
        claims: undefined,
        action,
        params: action === "contents:write" ? push("refs/heads/x") : {},
        ...(home === undefined ? {} : { home }),
        seed: (sql) => {
          const { workflowId } = CiRunsSql.registerWorkflow(
            sql,
            1,
            { path: ".githost/workflows/ci.yml", name: "CI" },
            STARTED,
          );
          const headOid = "a".repeat(40);
          const run = CiRunsSql.insertRun(
            sql,
            1,
            {
              workflowId,
              title: null,
              event,
              headOid,
              headBranch: "main",
              actor: by,
              triggeringActor: by,
              status: "in_progress",
              pulls: [],
              act: Acts.NOBODY,
              noSecrets: null,
            },
            STARTED,
          );
          const { checkId } = CiSql.insertCheck(
            sql,
            1,
            {
              kind: "job",
              headOid,
              headBranch: "main",
              name: "build",
              creator: by,
              status: "in_progress",
              conclusion: null,
              detailsUrl: null,
              externalId: null,
              startedAt: STARTED,
              completedAt: null,
              output: null,
              job: {
                runId: run.runId,
                suiteId: run.suiteId,
                attempt: 1,
                key: "build",
                needs: [],
              },
            },
            STARTED,
          );
          return {
            kind: "job",
            repoId: 1,
            run: run.runId,
            job: checkId,
            attempt: 1,
            perms: { contents: "write" },
          };
        },
      },
      how,
    );
  };
  const agentsRun = (
    home: Partial<Reach.StandingAnswer>,
    action: Action = "contents:write",
  ): Promise<Counted> =>
    decideJob({ accountId: AGENT_ID, ownerId: AGENT_OWNER }, action, home);
  const allowed = { ok: true, role: "write", bypass: null };
  const stopped = { at: STARTED + 1, by: "mona" };

  it("writes while the agent may work, asking its home once", async () => {
    const r = await agentsRun({});
    expect(r).toEqual({ outcome: allowed, role: 0, standings: [AGENT_OWNER] });
  });

  it("asks its home once for a push of many refs", async () => {
    const by = { accountId: AGENT_ID, ownerId: AGENT_OWNER };
    const r = await decideJob(by, "contents:write", {}, "push");
    expect(r).toEqual({ outcome: allowed, role: 0, standings: [AGENT_OWNER] });
  });

  it("writes nothing once the agent is stopped or revoked, and still reads", async () => {
    const no = refused(403, "agent-stopped");
    expect((await agentsRun({ stopped })).outcome).toEqual(no);
    expect((await agentsRun({ ended: true })).outcome).toEqual(no);
    const read = await agentsRun({ stopped }, "contents:read");
    expect(read).toEqual({ outcome: allowed, role: 0, standings: [] });
  });

  it("started before the agent was stopped, isn't brought back by starting it again; one started since writes", async () => {
    const before = await agentsRun({ resumedAt: STARTED + 1 });
    expect(before.outcome).toEqual(refused(403, "agent-stopped"));
    const since = await agentsRun({ resumedAt: STARTED - 1 });
    expect(since.outcome).toEqual(allowed);
  });

  it("finishes once the agent is retired, unless it was set going after, or cut off before", async () => {
    const no = refused(403, "agent-stopped");
    const cut = { ended: true, stopped };
    const free = await agentsRun({ ...cut, retiredAt: STARTED + 1 });
    expect(free.outcome).toEqual(allowed);
    // What it saves while its session stops starts runs too.
    const after = await agentsRun({ ...cut, retiredAt: STARTED - 1 });
    expect(after.outcome).toEqual(no);
    const again = { resumedAt: STARTED + 1, retiredAt: STARTED + 2 };
    expect((await agentsRun({ ...cut, ...again })).outcome).toEqual(no);
  });

  it("goes on when a schedule started it after the agent retired, and stops when it was suspended first or revoked since", async () => {
    const by = { accountId: AGENT_ID, ownerId: AGENT_OWNER };
    const decided = async (
      home: Partial<Reach.StandingAnswer>,
      event: string,
    ): Promise<unknown> =>
      (await decideJob(by, "contents:write", home, "can", event)).outcome;
    const no = refused(403, "agent-stopped");
    const retired = { ended: true, retiredAt: STARTED - 1 };
    expect(await decided(retired, "schedule")).toEqual(allowed);
    // Anything else it seems to set going after it retired writes nothing.
    for (const event of ["push", "workflow_dispatch", "issues"])
      expect(await decided(retired, event), event).toEqual(no);
    // Its home keeps no `retiredAt` for one suspended before it retired, and drops it on a revocation.
    expect(await decided({ ended: true, stopped }, "schedule")).toEqual(no);
    expect(await decided({ ended: true }, "schedule")).toEqual(no);
  });

  it("is left alone when a person started it, and refused when the agent's home isn't known", async () => {
    const write = "contents:write";
    const persons = await decideJob(
      { accountId: PERSON, ownerId: null },
      write,
      undefined,
    );
    expect(persons).toEqual({ outcome: allowed, role: 0, standings: [] });
    const unknown = await decideJob(
      { accountId: AGENT_ID, ownerId: null },
      write,
      undefined,
    );
    expect(unknown.outcome).toEqual(refused(403, "no-grant"));
  });
});

describe("can: branch protection", () => {
  const admin = { role: "admin" as const };
  it("refuses a direct push to a protected branch, admins included under the migrated rule", async () => {
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("main"),
        reach: writer,
        patterns: ["main"],
      }),
    ).toEqual(refused(403, "forbidden"));
    expect(
      await decide({
        claims: person(OWNER),
        action: "contents:write",
        params: push("main"),
        patterns: ["main"],
      }),
    ).toEqual(refused(403, "forbidden"));
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("topic"),
        reach: writer,
        patterns: ["main"],
      }),
    ).toMatchObject({ ok: true, bypass: null });
  });

  it("lets an admin through when admins aren't enforced, and a named account, reporting the bypass and what it skips", async () => {
    const skipped: (readonly string[])[] = [];
    const tell = (a: Answer) => {
      skipped.push(a.skipped);
    };
    const loose: Protection.Rule = { ...MIGRATED, enforceAdmins: false };
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("main"),
        reach: admin,
        patterns: ["main"],
        rules: [loose],
        tell,
      }),
    ).toEqual({ ok: true, role: "admin", bypass: "refs/heads/main" });
    const named: Protection.Rule = { ...MIGRATED, bypass: [PERSON] };
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("main"),
        reach: writer,
        patterns: ["main"],
        rules: [named],
        tell,
      }),
    ).toEqual({ ok: true, role: "write", bypass: "refs/heads/main" });
    // A force push past the rule is the admin's alone, as on GitHub: the named bypass covers pull
    // requests only.
    const force = { ...push("main"), force: true };
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: force,
        reach: writer,
        patterns: ["main"],
        rules: [named],
      }),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: force,
        reach: admin,
        patterns: ["main"],
        rules: [loose],
        tell,
      }),
    ).toEqual({ ok: true, role: "admin", bypass: "refs/heads/main" });
    // A rule without a pull request requirement: an admin's force push past it is named too.
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: force,
        reach: admin,
        patterns: ["main"],
        rules: [{ ...loose, reviews: null }],
        tell,
      }),
    ).toEqual({ ok: true, role: "admin", bypass: "refs/heads/main" });
    // Written to the audit log with the move (audit-bypass.ts).
    expect(skipped).toEqual([
      ["pull_request"],
      ["pull_request"],
      ["pull_request", "non_fast_forward"],
      ["non_fast_forward"],
    ]);
  });

  it("lets a writer create a branch a rule covers, unless the rule refuses creating one; a change to it is held", async () => {
    const open: Protection.Rule = { ...MIGRATED, blockCreations: false };
    const ask = (rule: Protection.Rule, more: Params, who = PERSON) =>
      decide({
        claims: person(who),
        action: "contents:write",
        params: push("release/1", more),
        reach: who === PERSON ? writer : admin,
        patterns: ["release/*"],
        rules: [rule],
      });
    const no = refused(403, "forbidden");
    const create = { create: true };
    expect(await ask(open, create)).toEqual({
      ok: true,
      role: "write",
      bypass: null,
    });
    expect(await ask(open, {})).toEqual(no);
    expect(await ask(MIGRATED, create)).toEqual(no);
    // On its own, with nothing else asked of a change.
    const alone: Protection.Rule = { ...MIGRATED, reviews: null };
    expect(await ask(alone, create)).toEqual(no);
    expect(await ask(alone, {})).toMatchObject({ ok: true });
    // A locked branch isn't created either.
    expect(await ask({ ...open, lock: true }, create)).toEqual(no);
  });

  it("lets a bypass create a branch the rule refuses, named as that in the audit log", async () => {
    const skipped: (readonly string[])[] = [];
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("release/1", { create: true }),
        reach: writer,
        patterns: ["release/*"],
        rules: [{ ...MIGRATED, bypass: [PERSON] }],
        tell: (a) => {
          skipped.push(a.skipped);
        },
      }),
    ).toEqual({ ok: true, role: "write", bypass: "refs/heads/release/*" });
    expect(skipped).toEqual([["creation"]]);
  });

  it("lets a member of an allowed team through, and no other team", async () => {
    const teamRule: Protection.Rule = {
      ...MIGRATED,
      bypassTeams: [{ id: 7, slug: "release" }],
    };
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("main"),
        reach: { ...writer, teams: [7] },
        patterns: ["main"],
        rules: [teamRule],
      }),
    ).toEqual({ ok: true, role: "write", bypass: "refs/heads/main" });
    expect(
      await decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("main"),
        reach: { ...writer, teams: [8] },
        patterns: ["main"],
        rules: [teamRule],
      }),
    ).toEqual(refused(403, "forbidden"));
  });

  it("holds an admin to nothing in a rule that doesn't enforce admins, and names each part they went past (githost#603)", async () => {
    const rule: Protection.Rule = {
      ...MIGRATED,
      reviews: null,
      enforceAdmins: false,
      lock: true,
      blockCreations: true,
    };
    const may = async (
      reach: Partial<Reach.RoleAnswer>,
      params: Params,
      rules: readonly Protection.Rule[] = [rule],
    ) => {
      let skipped: readonly string[] = [];
      const answer = await decide({
        claims: person(PERSON),
        action: "contents:write",
        params,
        reach,
        patterns: ["main"],
        rules,
        tell: (a) => {
          skipped = a.skipped;
        },
      });
      return answer.ok ? skipped : answer.status;
    };
    const ways = [
      push("main"),
      push("main", { force: true }),
      push("main", { delete: true }),
      push("main", { create: true }),
    ];
    const all = (
      reach: Partial<Reach.RoleAnswer>,
      rules?: readonly Protection.Rule[],
    ) => Promise.all(ways.map((w) => may(reach, w, rules)));
    expect(await all(admin)).toEqual([
      ["update"],
      ["update", "non_fast_forward"],
      ["update", "deletion"],
      ["update", "creation"],
    ]);
    expect(await all(writer)).toEqual([403, 403, 403, 403]);
    // Named to skip its pull request: a lock still holds them.
    expect(await all(writer, [{ ...rule, bypass: [PERSON] }])).toEqual([
      403, 403, 403, 403,
    ]);
    expect(await all(admin, [{ ...rule, enforceAdmins: true }])).toEqual([
      403, 403, 403, 403,
    ]);
  });

  it("holds nobody to a rule that's off, and a broader one covers its branch meanwhile (githost#603)", async () => {
    const locked: Protection.Rule = {
      ...MIGRATED,
      reviews: null,
      lock: true,
      off: { byId: OWNER, at: 1 },
    };
    const pushes = (
      patterns: readonly string[],
      rules: readonly Protection.Rule[],
    ) =>
      decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push("main"),
        reach: writer,
        patterns,
        rules,
      });
    expect(await pushes(["main"], [{ ...locked, off: null }])).toMatchObject({
      ok: false,
    });
    expect(await pushes(["main"], [locked])).toMatchObject({
      ok: true,
      bypass: null,
    });
    expect(await pushes(["main", "*"], [locked, MIGRATED])).toMatchObject({
      ok: false,
    });
  });

  it("holds a branch to every rule that covers it: past one isn't past the next, and a refusal names those that hold (githost#1047)", async () => {
    const plain: Protection.Rule = {
      ...MIGRATED,
      reviews: null,
      enforceAdmins: false,
      deletions: true,
      blockCreations: false,
      forcePushes: true,
    };
    const lets: Protection.Rule = { ...MIGRATED, bypass: [PERSON] };
    const may = async (
      mine: Protection.Rule,
      broad: Protection.Rule,
      reach: Partial<Reach.RoleAnswer> = writer,
      more: Params = {},
      action: Action = "contents:write",
    ) => {
      let said = "";
      let past: readonly string[] = [];
      let skipped: readonly string[] = [];
      const answer = await decide({
        claims: person(PERSON),
        action,
        params: push("main", more),
        reach,
        // The broad one first: which is more specific doesn't matter to whether either holds.
        patterns: ["*", "main"],
        rules: [broad, mine],
        tell: (a) => {
          past = a.past;
          skipped = a.skipped;
        },
        refusedSaying: (m) => {
          said = m;
        },
      });
      return answer.ok ? { past, skipped } : said;
    };
    // The one for `main` asks nothing, and the broader one still holds it, either way round.
    expect(await may(plain, MIGRATED)).toMatch(
      /merge a pull request instead, by the rule for \*/,
    );
    expect(await may(MIGRATED, plain)).toMatch(/by the rule for main/);
    expect(await may(plain, plain)).toEqual({ past: [], skipped: [] });
    // Named by one of them, or an administrator only one of them holds.
    expect(await may(lets, MIGRATED)).toMatch(/by the rule for \*/);
    expect(await may(lets, MIGRATED)).not.toMatch(/by the rule for main/);
    const loose: Protection.Rule = { ...MIGRATED, enforceAdmins: false };
    expect(await may(loose, MIGRATED, admin)).toMatch(/by the rule for \*/);
    // Past both.
    const both = ["refs/heads/main", "refs/heads/*"];
    expect(await may(lets, lets)).toEqual({
      past: both,
      skipped: ["pull_request"],
    });
    expect(await may(loose, lets, admin)).toEqual({
      past: both,
      skipped: ["pull_request"],
    });
    // One past, one that asks nothing of a push.
    expect(await may(lets, plain)).toEqual({
      past: ["refs/heads/main"],
      skipped: ["pull_request"],
    });
    // Each that refuses is named, with its own reason.
    const locked: Protection.Rule = { ...plain, lock: true };
    expect(await may(MIGRATED, locked)).toMatch(
      /pull request instead, by the rule for main .*locked, by the rule for \*/,
    );
    const force = { force: true };
    expect(
      await may({ ...plain, forcePushes: false }, plain, writer, force),
    ).toMatch(/force pushes are not allowed, by the rule for main/);
    expect(await may(plain, MIGRATED, writer, { delete: true })).toMatch(
      /by the rule for \*/,
    );
    expect(await may(plain, MIGRATED, writer, { create: true })).toMatch(
      /aren't allowed here/,
    );
    // A merge: a lock in either stops it.
    expect(await may(plain, locked, writer, {}, "pulls:merge")).toMatch(
      /by the rule for \*/,
    );
    expect(await may(locked, plain, admin, {}, "pulls:merge")).toMatchObject({
      past: both,
    });
  });

  it("holds nobody on a branch a rule leaves out (githost#1047)", async () => {
    const pushes = (branch: string) =>
      decide({
        claims: person(PERSON),
        action: "contents:write",
        params: push(branch),
        reach: writer,
        patterns: ["**"],
        rules: [{ ...MIGRATED, exclude: ["refs/heads/wip/*"] }],
      });
    expect(await pushes("wip/a")).toMatchObject({ ok: true, bypass: null });
    expect(await pushes("wip/a/b")).toMatchObject({ ok: false });
    expect(await pushes("main")).toMatchObject({ ok: false });
  });

  it("refuses deleting unless allowed, any write to a locked branch, and the merge queue's refs", async () => {
    const owner = person(OWNER);
    expect(
      await decide({
        claims: owner,
        action: "contents:write",
        params: push("main", { delete: true }),
        patterns: ["main"],
      }),
    ).toEqual(refused(403, "forbidden"));
    expect(
      await decide({
        claims: owner,
        action: "contents:write",
        params: push("main", { delete: true }),
        patterns: ["main"],
        rules: [{ ...MIGRATED, deletions: true }],
      }),
    ).toMatchObject({ ok: true });
    expect(
      await decide({
        claims: owner,
        action: "contents:write",
        params: push("main"),
        patterns: ["main"],
        rules: [{ ...MIGRATED, lock: true }],
      }),
    ).toEqual(refused(403, "forbidden"));
    const queued: Protection.Rule = {
      ...MIGRATED,
      mergeQueue: {
        timeout: 60,
        grouping: "ALLGREEN",
        maxBuild: 5,
        maxMerge: 5,
        minMerge: 1,
        minWait: 0,
        method: "MERGE",
      },
    };
    expect(
      await decide({
        claims: owner,
        action: "contents:write",
        params: push("refs/heads/gh-readonly-queue/main/pr-1"),
        patterns: ["main"],
        rules: [queued],
      }),
    ).toEqual(refused(403, "forbidden"));
  });
});

describe("can: an agent's standing", () => {
  it("refuses a seal older than the home Tenant's version, and accepts a fresh one", async () => {
    expect(
      await decide({
        claims: agent(AGENT_OWNER, 1),
        action: "contents:read",
        reach: { role: "read", version: 2 },
      }),
    ).toEqual(refused(401, "grant-stale"));
    expect(
      await decide({
        claims: agent(AGENT_OWNER, 2),
        action: "contents:read",
        reach: { role: "read", version: 2 },
      }),
    ).toMatchObject({ ok: true });
  });

  it("shows queued work (canStill) as done through the program it was armed through, and only then", async () => {
    const shown = async (armed: Partial<Acts.Credential>): Promise<unknown> => {
      const answers: Answer[] = [];
      const counted = await decideCounted(
        {
          claims: person(PERSON),
          action: "contents:read",
          reach: { role: "write" },
          armed,
          tell: (answer) => answers.push(answer),
        },
        "canStill",
      );
      const answer = answers[0];
      if (answer === undefined)
        throw new Error("it was refused: " + JSON.stringify(counted));
      const actor = Acts.actorOf(answer.act);
      return [
        answer.subject.via,
        answer.subject.viaApp,
        actor?.via ?? null,
        actor?.viaApp ?? null,
      ];
    };
    expect(await shown({ via: "deploys", viaApp: 4242 })).toEqual([
      "deploys",
      4242,
      "deploys",
      4242,
    ]);
    expect(await shown({})).toEqual([null, null, null, null]);
  });

  it("acts as an agent for queued work (canStill) as its role stands now, within the credential it armed the work with", async () => {
    // A merge queue landing as the agent that enqueued: no seal now, only what its act recorded.
    const queued = (
      armed: Partial<Acts.Credential>,
      role: Reach.Role | null = "write",
      visibility: "public" | "private" = "public",
      action: Action = "contents:read",
      params: Params = {},
    ) =>
      decideCounted(
        {
          claims: agent(),
          action,
          params,
          // Its home's version went up since it armed the work, which no seal here says: its role now counts.
          reach: { role, version: 4 },
          armed,
        },
        "canStill",
        visibility,
      ).then((d) => d.outcome);
    const writes = (
      armed: Partial<Acts.Credential>,
      role?: Reach.Role | null,
    ) => queued(armed, role, "private", "contents:write", push("topic"));
    expect(await queued({})).toMatchObject({ ok: true });
    expect(await writes({})).toMatchObject({ ok: true });
    // Lowered or taken away since: its role, read live, bounds it.
    expect(await queued({}, null, "private")).toEqual(
      refused(404, "not-found"),
    );
    expect(await writes({}, "read")).toMatchObject({ ok: false });
    // Raised since, it still does no more than the credential it armed the work with let it.
    expect(await writes({ scopes: { contents: "write" } })).toMatchObject({
      ok: true,
    });
    expect(await writes({ scopes: { contents: "read" } })).toMatchObject({
      ok: false,
    });
    expect(
      await writes({ refs: [["refs/heads/topic"], ["refs/heads/*"]] }),
    ).toMatchObject({ ok: true });
    expect(
      await writes({ refs: [["refs/heads/*"], ["refs/heads/agent/*"]] }),
    ).toMatchObject({ ok: false });
  });

  it("acts for an agent without a seal as its home has it now: stopped there, it writes and reads nothing", async () => {
    // No seal carries a stop here, so the home's is the one that counts, on both of canStill's
    // paths: the owner's Tenant's answer, and the home asked alone where the floor is enough.
    const stop = { at: 1, by: "mona" };
    const acting = (
      action: Action,
      visibility: "public" | "private",
      stopped: Reach.AgentStop | null,
      params?: Params,
    ) =>
      decideCounted(
        {
          claims: agent(AGENT_OWNER, 4),
          action,
          ...(params === undefined ? {} : { params }),
          reach: { role: "write", version: 4, stopped },
          home: { stopped },
        },
        "canStill",
        visibility,
      ).then((d) => d.outcome);
    for (const visibility of ["private", "public"] as const) {
      expect(
        await acting("contents:write", visibility, null, push("topic")),
      ).toMatchObject({ ok: true });
      expect(
        await acting("contents:write", visibility, stop, push("topic")),
      ).toEqual(refused(403, "agent-stopped"));
      expect(await acting("issues:write", visibility, stop)).toEqual(
        refused(403, "agent-stopped"),
      );
      // Asked with no ref, as a schedule asks before it runs: nothing names a ref after it.
      expect(await acting("contents:write", visibility, stop)).toEqual(
        refused(403, "agent-stopped"),
      );
      expect(await acting("contents:read", visibility, stop)).toEqual(
        refused(403, "agent-stopped"),
      );
      expect(await acting("contents:read", visibility, null)).toMatchObject({
        ok: true,
      });
    }
    // Its role gone at the owner's, it's refused as it would be with a seal.
    expect(
      await decideCounted(
        {
          claims: agent(AGENT_OWNER, 4),
          action: "contents:write",
          params: push("topic"),
          reach: { role: null, version: 4 },
        },
        "canStill",
        "private",
      ).then((d) => d.outcome),
    ).toEqual(refused(404, "not-found"));
  });

  it("reads a session's guide from auth's queue as its agent starter, as the starter stands now (guideReaderOf)", async () => {
    // auth's claim acting for the starter by id says nothing of its owner: without the owner auth
    // records, every agent's start was refused (no-role, 2026-12-17).
    const read = (
      visibility: "public" | "private",
      role: Reach.Role | null = "read",
    ) =>
      decideCounted(
        {
          claims: agent(AGENT_OWNER, 4),
          action: "contents:read",
          reach: { role, version: 4 },
        },
        "guide",
        visibility,
      ).then((d) => d.outcome);
    expect(await read("private")).toMatchObject({ ok: true });
    expect(await read("public")).toMatchObject({ ok: true });
    // Its role taken away since it started the session: refused as queued work is.
    expect(await read("private", null)).toEqual(refused(404, "not-found"));
  });

  it("refuses an agent whose owner isn't known, so its standing can't be read, however it arrives", async () => {
    // Its id says what it is; without the owner nothing says where its home is.
    const claims: ClaimsPrincipal = {
      ...agent(),
      id: 2 ** 40 + 1,
      owner: null,
    };
    const c: Case = {
      claims,
      action: "contents:write",
      params: push("topic"),
      reach: writer,
    };
    for (const by of ["canStill", "can"] as const)
      expect((await decideCounted(c, by)).outcome).toEqual(
        refused(403, "no-grant"),
      );
  });

  it("refuses an agent's seal from before its token was revoked, and accepts the fresh one", async () => {
    // Revoking a token bumped the home Tenant's version from 0 to 1.
    const revoked = { role: "read" as const, version: 1 };
    expect(
      await decide({
        claims: agent(AGENT_OWNER, 0),
        action: "contents:read",
        reach: revoked,
      }),
    ).toEqual(refused(401, "grant-stale"));
    expect(
      await decide({
        claims: agent(AGENT_OWNER, 1),
        action: "contents:read",
        reach: revoked,
      }),
    ).toMatchObject({ ok: true });
  });

  it("asks the Tenant even for the owner's own agent, so what's taken from it reaches it", async () => {
    expect(
      await decide({
        claims: agent(OWNER, 1),
        action: "contents:read",
        reach: { role: "admin", version: 3 },
      }),
    ).toEqual(refused(401, "grant-stale"));
  });

  it("holds an agent on a token to it: a repository it leaves out, and a permission it lacks", async () => {
    const hidden = await decideCounted(
      {
        claims: agentOn({ repos: [2] }),
        action: "contents:read",
        reach: { role: "read", version: 1 },
      },
      "can",
      "private",
    );
    expect(hidden.outcome).toEqual(refused(404, "not-found"));
    expect(
      await decide({
        claims: agentOn({ scopes: { contents: "read" } }),
        action: "contents:write",
        params: push("topic"),
        reach: { ...writer, version: 1 },
      }),
    ).toEqual(refused(403, "forbidden"));
  });

  it("does nothing for one revoked or retired, whatever its role and however fresh its seal", async () => {
    for (const action of ["contents:write", "issues:write"] as const) {
      let code: string | undefined;
      expect(
        await decide({
          claims: agent(),
          action,
          reach: { ...writer, version: 1, ended: true },
          refusedAs: (told) => {
            code = told;
          },
        }),
      ).toEqual(refused(403, "forbidden"));
      expect(code).toBe("agent_ended");
    }
  });
});

describe("can: an agent works where it has a role, whoever made it (githost#609, githost#734)", () => {
  const none: Partial<Reach.RoleAnswer> = { version: 1 };
  const holds: Partial<Reach.RoleAnswer> = {
    ...writer,
    inside: true,
    version: 1,
  };
  const act = (
    action: Action,
    reach: Partial<Reach.RoleAnswer>,
    visibility: "public" | "private" | "internal",
    by: "can" | "allows" = "can",
  ): Promise<Counted> =>
    decideCounted(
      {
        claims: agent(),
        action,
        reach,
        ...(action === "contents:write" ? { params: push("topic") } : {}),
      },
      by,
      visibility,
    );

  it("works where it has one, whatever the repository's visibility", async () => {
    for (const visibility of ["public", "internal", "private"] as const) {
      const { outcome } = await act("contents:write", holds, visibility);
      expect(outcome).toMatchObject({ ok: true, role: "write" });
    }
  });

  it("with none, reads what's public, and changes nothing there that any account may", async () => {
    for (const by of ["can", "allows"] as const) {
      const read = await act("contents:read", none, "public", by);
      expect(read.outcome).toMatchObject({ ok: true });
      const opened = await act("issues:write", none, "public", by);
      expect(opened.outcome).toEqual(refused(403, "forbidden"));
    }
  });

  it("with none, finds no internal or private repository", async () => {
    for (const by of ["can", "allows"] as const)
      for (const visibility of ["internal", "private"] as const) {
        const { outcome } = await act("contents:read", none, visibility, by);
        expect(outcome).toEqual(refused(404, "not-found"));
      }
  });

  it("asks its home alone for a public read, and the owner's Tenant alone for the rest", async () => {
    expect(await act("contents:read", holds, "public", "allows")).toMatchObject(
      { role: 0, standings: [AGENT_OWNER] },
    );
    expect(
      await act("contents:read", holds, "internal", "allows"),
    ).toMatchObject({
      outcome: { ok: true },
      role: 1,
      standings: [],
    });
  });

  it("names who caps it only where it was given a role by name", async () => {
    const cappedBy: Reach.CappedBy = {
      accountId: 9,
      login: "hubot",
      role: null,
    };
    const by = async (named: boolean | undefined): Promise<Outcome> =>
      (
        await act(
          "contents:read",
          { ...none, cappedBy, ...(named === undefined ? {} : { named }) },
          "private",
        )
      ).outcome;
    expect(await by(true)).toEqual(refused(403, "forbidden"));
    expect(await by(false)).toEqual(refused(404, "not-found"));
    expect(await by(undefined)).toEqual(refused(404, "not-found"));
  });
});

describe("can: an agent its chain caps", () => {
  // product-head: one answer everywhere, and a refusal that names the cap.
  const capped = async (
    role: Reach.Role | null,
    cappedBy: Reach.CappedBy,
    named = false,
    visibility: "private" | "public" = "private",
  ): Promise<{ outcome: Outcome; said: string }> => {
    let said = "";
    const { outcome } = await decideCounted(
      {
        claims: agent(),
        action: "contents:write",
        params: push("topic"),
        reach: { role, version: 1, cappedBy, named },
        refusedSaying: (message) => {
          said = message;
        },
      },
      "can",
      visibility,
    );
    return { outcome, said };
  };

  it("names who caps it when its role is too low", async () => {
    const { outcome, said } = await capped("read", {
      accountId: 9,
      login: "githost/sh-sysdog",
      role: "read",
    });
    expect(outcome).toEqual(refused(403, "forbidden"));
    expect(said).toContain(
      "needs the write role (you have read): builder-7 is capped by githost/sh-sysdog, who has only read here",
    );
  });

  it("names who caps it to nothing where it was given a role by name, and hides it otherwise", async () => {
    const sysdog = { accountId: 9, login: "githost/sh-sysdog", role: null };
    // A role on every repository would let it probe for private names its chain can't see.
    expect((await capped(null, sysdog)).outcome).toEqual(
      refused(404, "not-found"),
    );
    const { outcome, said } = await capped(null, sysdog, true);
    expect(outcome).toEqual(refused(403, "forbidden"));
    expect(said).toBe(
      "builder-7 is capped by githost/sh-sysdog, who has no role here (whoever gives githost/sh-sysdog a role here unblocks it)",
    );
    // Somebody the owner's Tenant doesn't know, as whoever has nothing there: in words, never by a number.
    expect(
      (await capped(null, { accountId: 2, login: null, role: null }, true))
        .said,
    ).toBe(
      "builder-7 is capped by the person it works for, who has no role here (whoever gives that person a role here unblocks it)",
    );
  });

  it("names who caps it to nothing on a public repository too, where another role for it wouldn't help", async () => {
    const { outcome, said } = await capped(
      null,
      { accountId: 9, login: "ada", role: null },
      true,
      "public",
    );
    expect(outcome).toEqual(refused(403, "forbidden"));
    expect(said).toBe(
      "builder-7 is capped by ada, who has no role here (whoever gives ada a role here unblocks it)",
    );
  });
});

describe("can: who may act at all", () => {
  // An agent a person made counts as itself in a required review (Reach.RoleAnswer.countsAs), role
  // or none: so one nobody gave a role reviews as a reader, whose approval counts for nothing
  // (reader-verdicts.test.ts), or a person's own agent could approve for them.
  it("takes a judgment from an agent given read, and no review from one with no role on a public repository", async () => {
    for (const [reach, judges, reviews] of [
      [{ version: 1 }, false, false],
      [{ role: "read", inside: true, version: 1 }, true, false],
      [{ role: "write", inside: true, version: 1 }, true, true],
    ] as const)
      for (const [action, ok] of [
        ["pulls:judge", judges],
        ["pulls:review", reviews],
      ] as const)
        expect(
          await decide({ claims: agent(), action, reach }),
          action,
        ).toMatchObject(ok ? { ok } : { ok, status: 403 });
  });

  it("lets anyone read a public repository, and asks a signed-out writer to sign in", async () => {
    expect(
      await decide({ claims: undefined, action: "contents:read" }),
    ).toMatchObject({ ok: true, role: "read" });
    expect(
      await decide({
        claims: undefined,
        action: "contents:write",
        params: push("main"),
      }),
    ).toEqual(refused(401, "unauthenticated"));
  });
});

describe("can: path grants", () => {
  it("answers a gate that holds a path-limited writer to its folders, the hooks among them", async () => {
    const name = "can-paths";
    const stub = env.RepoDomain.getByName(
      name,
    ) as DurableObjectStub<RepoDomain>;
    const seal = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "construct", anonymous: true },
    });
    await stub.fetch("https://repo/", {
      method: "POST",
      headers: {
        authorization: "Bearer " + seal,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        repoId: 1,
        ownerId: OWNER,
        tenantId: OWNER,
        name,
        visibility: "private",
      }),
    });
    const verdicts = await runInDurableObject(
      stub,
      async (instance: RepoDomain) => {
        const reach = (paths: Reach.GrantScope[]): Reach.RoleAnswer => ({
          role: "write",
          inside: true,
          epoch: 1,
          refs: [],
          paths,
          countsAs: null,
          named: false,
          blocked: false,
          cappedBy: null,
          version: null,
          ended: false,
          stopped: null,
          teams: [],
          shutOut: false,
          org: false,
        });
        const ports = (answer: Reach.RoleAnswer): Repo.Ports => ({
          beacon: NO_BEACON,
          crossRefs: NO_CROSS_REFS,
          projectFacts: NO_PROJECTS,
          webhooks: NO_WEBHOOKS,
          forks: unusedForks,
          jobs: NO_JOBS,
          planner: NO_PLANNER,
          tenant: {
            role: async () => answer,
            roles: () => Promise.reject(new Error("no roles batch here")),
            standing: () => Promise.reject(new Error("no standing reads here")),
            reserve: async () => ({ ok: true, reservationId: "r" }),
            countImages: () => Promise.resolve(),
            chargeCi: () => Promise.resolve(),
            addAgentCi: () => Promise.resolve(),
            places: () => Promise.reject(new Error("no places here")),
            admitCi: () => Promise.resolve({ ok: true as const }),
            settle: async () => {},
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
            approvers: () => Promise.resolve([]),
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
            unlist: async () => {},
          },
          engine: noEngine,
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
            settle: () => Promise.reject(new Error("unused")),
            wikiOf: async () => null,
            markDeleted: async () => {},
            restore: async () => {},
            release: async () => {},
            placeholders: () => Promise.resolve(new Map()),
            codeOwners: async () => ({ owner: null, ids: new Map() }),
            authors: async () => new Map(),
            logins: async () => new Map(),
            move: async () => "moved" as const,
            whoAct: () => Promise.resolve(new Set()),
            peopleOf: () => Promise.resolve([]),
            siteAdmins: () => Promise.resolve({ owner: null, ids: [] }),
            askHearers: () =>
              Promise.resolve({ owner: null, saver: null, people: [] }),
            takenNames: async () => new Set<string>(),
            ids: async () => new Map<string, number>(),
            rename: () => Promise.resolve("renamed" as const),
          },
        });
        const built = instance.initContext(reads(env.directory));
        if (built === undefined) throw new Error("not constructed");
        const context = {
          ...built,
          ports: ports(
            reach([{ accountId: PERSON, login: "u22", patterns: ["docs/"] }]),
          ),
        };
        const limited = await can(
          { context, claims: person(PERSON), iss: "auth" },
          "contents:write",
          { ref: "topic" },
        );
        const plain = await can(
          {
            context: { ...context, ports: ports(reach([])) },
            claims: person(PERSON),
            iss: "auth",
          },
          "contents:write",
          { ref: "topic" },
        );
        return {
          inside: limited.paths.check(["docs/a.md"], true).ok,
          outside: limited.paths.check(["src/a.ts"], true),
          capped: limited.paths.check(["docs/a.md"], false).ok,
          plain: plain.paths.limited,
          hooks: plain.paths.check([".githost/register.ts"], true).ok,
        };
      },
    );
    expect(verdicts.inside).toBe(true);
    expect(verdicts.outside).toMatchObject({
      ok: false,
      path: "src/a.ts",
      source: "u22's role here",
    });
    expect(verdicts.capped).toBe(false);
    // A mod is code in the repository: any writer's, as every other file is.
    expect(verdicts.plain).toBe(false);
    expect(verdicts.hooks).toBe(true);
  });
});

describe("can: a credential never sees less than a visitor with none", () => {
  const token = (over: Partial<ClaimsToken> = {}): ClaimsToken => ({
    id: "t1",
    scopes: { contents: "write", issues: "write", administration: "write" },
    repos: [2],
    refs: null,
    paths: null,
    expiresAt: null,
    agentsOrg: null,
    ...over,
  });
  const job = (
    over: Partial<Extract<Claims, { kind: "job" }>> = {},
  ): Claims => ({
    kind: "job",
    repoId: 2,
    run: 1,
    job: 1,
    attempt: 1,
    perms: { contents: "write" },
    ...over,
  });
  const admin: Partial<Reach.RoleAnswer> = {
    role: "admin",
    inside: true,
    version: 1,
  };
  /** Every credential that leaves repository 1 out, the owner's own among them. */
  const outside: readonly (readonly [string, Claims])[] = [
    ["the owner's token", person(OWNER, token())],
    ["an admin's token", person(PERSON, token())],
    ["an agent's token", agentOn({ repos: [2] })],
    ["another repository's job", job()],
  ];
  /** can()'s whole answer, or the refusal. */
  async function answerOf(
    claims: Claims | undefined,
    action: Action,
    visibility: "public" | "private" | "internal" = "public",
  ): Promise<Answer | Outcome> {
    let told: Answer | undefined;
    const { outcome } = await decideCounted(
      {
        claims,
        action,
        // Granted admin, so inside.
        reach: { ...admin, inside: true },
        tell: (a) => {
          told = a;
        },
      },
      "can",
      visibility,
    );
    return told ?? outcome;
  }
  const facts = (a: Answer | Outcome) =>
    "subject" in a
      ? {
          subject: a.subject,
          role: a.role,
          inside: a.inside,
          pushes: a.pushes,
          bypass: a.bypass,
        }
      : a;

  it("reads a public repository it leaves out exactly as a visitor, whoever is behind it", async () => {
    for (const action of [
      "metadata:read",
      "contents:read",
      "issues:read",
    ] as const) {
      const visitor = await answerOf(undefined, action);
      expect(facts(visitor)).toMatchObject({
        subject: { accountId: null, kind: "anonymous" },
        role: "read",
        inside: false,
        pushes: false,
      });
      for (const [who, claims] of outside) {
        const a = await answerOf(claims, action);
        expect(facts(a), who + " " + action).toEqual(facts(visitor));
        expect(a, who).toMatchObject({ visitor: true });
      }
    }
  });

  it("refuses it every write, and every read a visitor wouldn't get, as forbidden: never a 401", async () => {
    for (const action of [
      "contents:write",
      "issues:write",
      "pulls:write",
      "members:admin",
      "hooks:admin",
      "secrets:write",
    ] as const)
      for (const [who, claims] of outside)
        expect(await answerOf(claims, action), who + " " + action).toEqual(
          refused(403, "forbidden"),
        );
  });

  it("hides a private or internal repository it leaves out, as before", async () => {
    for (const visibility of ["private", "internal"] as const)
      for (const [who, claims] of outside)
        for (const action of ["contents:read", "contents:write"] as const)
          expect(
            await answerOf(claims, action, visibility),
            [who, visibility, action].join(" "),
          ).toEqual(refused(404, "not-found"));
  });

  it("reads as a visitor what a listed public repository's token has no permission for; a private one's is refused", async () => {
    const listed: readonly (readonly [string, Claims])[] = [
      [
        "a token",
        person(OWNER, token({ repos: [1], scopes: { contents: "read" } })),
      ],
      [
        "an agent's token",
        agentOn({ repos: [1], scopes: { contents: "read" } }),
      ],
    ];
    for (const [who, claims] of listed) {
      expect(facts(await answerOf(claims, "issues:read")), who).toEqual(
        facts(await answerOf(undefined, "issues:read")),
      );
      expect(await answerOf(claims, "issues:write"), who).toEqual(
        refused(403, "forbidden"),
      );
      expect(await answerOf(claims, "issues:read", "private"), who).toEqual(
        refused(403, "forbidden"),
      );
      // What it does have is still the caller's own.
      const own = await answerOf(claims, "contents:read");
      expect(own, who).toMatchObject({ role: "admin", inside: true });
      expect(own, who).not.toHaveProperty("visitor");
    }
  });

  it("still refuses a stale seal or an agent its home doesn't know, and an ended job in its own repository", async () => {
    const at = async (claims: Claims, reach: Partial<Reach.RoleAnswer>) =>
      decide({ claims, action: "contents:read", reach });
    expect(await at(agentOn({ repos: [2] }), { version: 2 })).toEqual(
      refused(401, "grant-stale"),
    );
    const lost = await decideCounted(
      { claims: agent(), action: "contents:read", home: null },
      "allows",
    );
    expect(lost.outcome).toEqual(refused(403, "no-grant"));
    expect(await at(job({ repoId: 1, perms: {} }), {})).toEqual(
      refused(404, "not-found"),
    );
  });
});

describe("allows(): a public repository's reads don't pass through its owner's Tenant", () => {
  const ok = { ok: true, role: "allowed", bypass: null };
  it("a signed-in stranger's read asks no Tenant; can() still asks the owner's for the role", async () => {
    const gate = await decideCounted(
      { claims: person(PERSON), action: "contents:read" },
      "allows",
    );
    expect(gate).toEqual({ outcome: ok, role: 0, standings: [] });
    const exact = await decideCounted(
      { claims: person(PERSON), action: "contents:read", reach: writer },
      "can",
    );
    expect(exact).toEqual({
      outcome: { ok: true, role: "write", bypass: null },
      role: 1,
      standings: [],
    });
  });

  it("an agent's read asks only its own home for its standing: one call, never the owner's Tenant", async () => {
    const r = await decideCounted(
      {
        claims: agentOn({ scopes: { contents: "read" } }),
        action: "contents:read",
        reach: { version: 1 },
      },
      "allows",
    );
    expect(r).toEqual({ outcome: ok, role: 0, standings: [AGENT_OWNER] });
  });

  it("the agent's standing still bounds it there: stale or missing; outside its token's repositories or permissions it reads as a visitor", async () => {
    const stale = await decideCounted(
      {
        claims: agent(),
        action: "contents:read",
        reach: { version: 2 },
      },
      "allows",
    );
    expect(stale.outcome).toEqual(refused(401, "grant-stale"));
    const none = await decideCounted(
      { claims: agent(), action: "contents:read", home: null },
      "allows",
    );
    expect(none.outcome).toEqual(refused(403, "no-grant"));
    const elsewhere = await decideCounted(
      {
        claims: agentOn({ repos: [999] }),
        action: "contents:read",
        reach: { version: 1 },
      },
      "allows",
    );
    expect(elsewhere).toEqual({
      outcome: ok,
      role: 0,
      standings: [AGENT_OWNER],
    });
    const unscoped = await decideCounted(
      {
        claims: agentOn({ scopes: { issues: "read" } }),
        action: "contents:read",
        reach: { version: 1 },
      },
      "allows",
    );
    expect(unscoped).toEqual({
      outcome: ok,
      role: 0,
      standings: [AGENT_OWNER],
    });
  });

  it("what the floor doesn't give still asks the owner's Tenant: a write, and any private read", async () => {
    const write = await decideCounted(
      { claims: person(PERSON), action: "contents:write", reach: writer },
      "allows",
    );
    expect([write.outcome.ok, write.role]).toEqual([true, 1]);
    const hidden = await decideCounted(
      { claims: person(PERSON), action: "contents:read" },
      "allows",
      "private",
    );
    expect([hidden.outcome, hidden.role]).toEqual([
      refused(404, "not-found"),
      1,
    ]);
  });
});

describe("can(): the owner's Tenant's answer is held for a minute for reads, never for writes", () => {
  it("a member's reads ask once; each write asks; a read after a write uses the write's answer", async () => {
    const r = await decideCounted(
      { claims: person(PERSON), action: "contents:read", reach: writer },
      "can",
      "private",
      [
        "contents:read",
        "pulls:read",
        "contents:write",
        "contents:write",
        "issues:read",
      ],
    );
    expect(r.outcome).toEqual({ ok: true, role: "write", bypass: null });
    // read (asks), read, read (held), write (asks), write (asks), read (held: the last write's).
    expect(r.role).toBe(3);
  });

  it("a refusal isn't held: each read of someone with no role asks, so one just granted reads at once", async () => {
    const r = await decideCounted(
      { claims: person(PERSON), action: "contents:read" },
      "can",
      "private",
      ["contents:read", "pulls:read"],
    );
    expect(r.outcome).toEqual(refused(404, "not-found"));
    // read (asks: no role), read (asks again), read (asks again).
    expect(r.role).toBe(3);
  });

  it("no role is held on a public repository, where everyone reads: its signed-in readers ask once", async () => {
    const r = await decideCounted(
      { claims: person(PERSON), action: "contents:read" },
      "can",
      "public",
      ["contents:read", "pulls:read"],
    );
    expect(r.outcome).toEqual({ ok: true, role: "read", bypass: null });
    expect(r.role).toBe(1);
  });

  it("an agent's reads are held too, while its seal names no newer version than the answer", async () => {
    const r = await decideCounted(
      {
        claims: agentOn({ scopes: { contents: "read" } }),
        action: "contents:read",
        reach: { ...writer, version: 1 },
      },
      "can",
      "private",
      ["contents:read"],
    );
    expect([r.outcome.ok, r.role]).toEqual([true, 1]);
    const newer = await decideCounted(
      {
        claims: agent(AGENT_OWNER, 2),
        action: "contents:read",
        reach: { ...writer, version: 1 },
      },
      "can",
      "private",
      ["contents:read"],
    );
    // The seal names version 2, the answer 1: each read asks again.
    expect(newer.role).toBe(2);
  });
});

describe("an archived repository", () => {
  it("is read-only to everyone, its admins too, in GitHub's words; its settings stay an admin's", async () => {
    const archive = (sql: SqlStorage): Claims => {
      sql.exec(
        "UPDATE repo SET settings = json_set(settings, '$.archived', json('true'))",
      );
      return person(OWNER);
    };
    const said: string[] = [];
    const as = (action: Action, params: Params = {}) =>
      decide({
        claims: person(OWNER),
        action,
        params,
        reach: { role: "admin" },
        seed: archive,
        refusedSaying: (m) => said.push(m),
      });
    for (const action of [
      "issues:write",
      "issues:triage",
      "pulls:write",
      "pulls:comment",
      "pulls:label",
      "pulls:triage",
      "labels:triage",
      "pulls:judge",
      "pulls:review",
      "pulls:merge",
      "actions:write",
    ] as const)
      expect(await as(action)).toEqual(refused(403, "forbidden"));
    expect(await as("contents:write", push("refs/heads/main"))).toEqual(
      refused(403, "forbidden"),
    );
    expect(new Set(said)).toEqual(
      new Set(["Repository was archived so is read-only."]),
    );
    expect(await as("contents:read")).toMatchObject({ ok: true });
    expect(await as("issues:read")).toMatchObject({ ok: true });
    expect(await as("labels:read")).toMatchObject({ ok: true });
    // Unarchiving is a setting: an admin still may.
    expect(await as("settings:write")).toMatchObject({ ok: true });
  });
});

describe("can: a wiki (program#395)", () => {
  it("decides as for its parent: the Tenant ranks the parent's row, and tells the wiki", async () => {
    const r = await decideCounted(
      {
        claims: person(PERSON),
        action: "contents:write",
        reach: writer,
        wikiOf: 1,
      },
      "can",
      "private",
    );
    expect(r.outcome).toEqual({ ok: true, role: "write", bypass: null });
    expect(asked).toEqual([{ repoId: 1, asker: 2 }]);
  });

  it("lets a token that names the parent reach its wiki, and one that names only the wiki not", async () => {
    const parent = await decideCounted(
      {
        claims: agentOn({ repos: [1] }),
        action: "contents:write",
        reach: writer,
        wikiOf: 1,
      },
      "can",
      "private",
    );
    expect(parent.outcome).toMatchObject({ ok: true, role: "write" });
    const wikiOnly = await decideCounted(
      {
        claims: agentOn({ repos: [2] }),
        action: "contents:read",
        reach: writer,
        wikiOf: 1,
      },
      "can",
      "private",
    );
    expect(wikiOnly.outcome).toMatchObject({ ok: false, status: 404 });
  });

  it("is read by anyone when its parent is public, without asking the Tenant", async () => {
    const r = await decideCounted(
      { claims: undefined, action: "contents:read", wikiOf: 1 },
      "can",
      "public",
    );
    expect(r.outcome).toMatchObject({ ok: true, role: "read" });
    expect(asked).toEqual([]);
  });

  it("is gone from view, to its writers too, while its parent has its wiki turned off (has_wiki)", async () => {
    const off = (sql: SqlStorage): Claims => {
      sql.exec(
        "UPDATE repo SET settings = json_set(settings, '$.hasWiki', json('false'))",
      );
      return person(PERSON);
    };
    for (const action of ["contents:read", "contents:write"] as const) {
      const r = await decideCounted(
        {
          claims: person(PERSON),
          action,
          reach: writer,
          wikiOf: 1,
          seed: off,
        },
        "can",
        "public",
      );
      expect(r.outcome).toMatchObject({ ok: false, status: 404 });
    }
  });
});

describe("can: blocked by whoever owns it (githost#363)", () => {
  const blocked: Partial<Reach.RoleAnswer> = { blocked: true };
  it("says so with a read, so a page offers nothing that would be refused", async () => {
    const read = async (reach: Partial<Reach.RoleAnswer>) => {
      const told: Answer[] = [];
      await decideCounted(
        {
          action: "metadata:read",
          claims: person(PERSON),
          reach,
          tell: (answer) => told.push(answer),
        },
        "can",
      );
      return told.at(-1);
    };
    expect(await read(blocked)).toMatchObject({ blocked: true });
    const free = await read({});
    expect(free).toBeDefined();
    expect(free).not.toHaveProperty("blocked");
  });

  it("reads a public repository and changes nothing there, by can() and allows() alike, asking the owner's Tenant for the write", async () => {
    for (const by of ["can", "allows"] as const) {
      const read = await decideCounted(
        { action: "contents:read", claims: person(PERSON), reach: blocked },
        by,
      );
      expect(read.outcome, by).toMatchObject({ ok: true });
      for (const action of ["issues:write", "pulls:write"] as const) {
        const wrote = await decideCounted(
          { action, claims: person(PERSON), reach: blocked },
          by,
        );
        expect([by, action, wrote.outcome, wrote.role]).toEqual([
          by,
          action,
          refused(403, "forbidden"),
          1,
        ]);
      }
      // Unblocked, the same write goes through at once: the answer is all it reads.
      const after = await decideCounted(
        { action: "issues:write", claims: person(PERSON), reach: {} },
        by,
      );
      expect(after.outcome, by).toMatchObject({ ok: true });
    }
  });

  it("refuses even a role it was given, and an agent acting for someone blocked, for every write", async () => {
    expect(
      await decide({
        action: "contents:write",
        claims: person(PERSON),
        params: push("refs/heads/main"),
        reach: { ...writer, blocked: true },
      }),
    ).toEqual(refused(403, "forbidden"));
    expect(
      await decide({
        action: "contents:write",
        claims: agent(),
        params: push("topic"),
        reach: { ...writer, inside: true, blocked: true },
      }),
    ).toEqual(refused(403, "forbidden"));
    expect(
      await decide({
        action: "contents:read",
        claims: agent(),
        reach: { ...writer, inside: true, blocked: true },
      }),
    ).toMatchObject({ ok: true });
  });
});
