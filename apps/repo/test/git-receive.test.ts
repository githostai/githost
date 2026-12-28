// git's push on repo, end to end in the Workers runtime: RepoService reads the framed head, checks
// git's claim, resolves the name, has the repository's RepoDomain start the receive (authorize,
// reserve, grant), pipes the pack to the engine's receive-pack (here a fake answering as
// apps/engine/test/fixtures do), and has RepoDomain commit what it answered. The Tenant is a fake
// port, so the reservation and the settle can be watched.
import { HttpError } from "@githost/lib/http-error";
import * as ActsSql from "../src/acts/acts-sql.ts";
import { actBy, actOf } from "./fixtures/acts.ts";
import { waitingIn } from "./fixtures/queue.ts";
import * as Acts from "../src/acts/acts.ts";
import { JOB_ID } from "@githost/directory/read";
import { runInDurableObject } from "cloudflare:test";
import { listPack } from "./fixtures/packs.ts";
import { unusedForks } from "./fixtures/forks-port.ts";
import { env } from "cloudflare:workers";
import { reads } from "@githost/directory/d1";
import type * as Inbox from "../src/inbox/inbox.ts";
import type {
  DurableObjectState,
  DurableObjectStub,
  SqlStorage,
} from "@cloudflare/workers-types";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { HooksService } from "@githost/hooks/client";
import {
  MODS_DEFAULT_PERMISSIONS,
  type SandboxEventInput,
} from "@githost/hooks/types";
import * as PushHooksSql from "../src/pushhooks/pushhooks-sql.ts";
import * as WebhooksSql from "../src/webhooks/webhooks-sql.ts";
import * as SecretScanningSql from "../src/secret-scanning/secret-scanning-sql.ts";
import { PLACEHOLDER_MS } from "../src/secret-scanning/secret-scanning.ts";
import { applyAspectMigrations } from "@githost/lib/migrate";
import * as QueueSql from "@githost/lib/queue-sql";
import type {
  ImportRequest,
  ImportResult,
  PathsOutside,
  ReceiveAnswer,
  ReceiveHead as EngineReceiveHead,
} from "@githost/engine/contract";
import {
  importIssuerKeys,
  openClaims,
  packsDigest,
  type Principal,
  type Token as ClaimsToken,
  sealExpiry,
} from "@githost/lib/claims";
import { updateRefusal } from "../src/git/git-push-checks.ts";
import {
  MAX_PUSH_BYTES,
  MAX_REF_UPDATES,
  pushFanout,
  pushReservation,
  pushWindowMs,
  TOO_MANY_UPDATES,
  tookTooLong,
  UNDECLARED_PUSH_BYTES,
} from "../src/git/git-receive.ts";
import type { EnginePort } from "../src/packs/engine-port.ts";
import { frame } from "../src/packs/packs-client.ts";
import type { ReceiveHead } from "../src/packs/packs.ts";
import { cloneDeclined } from "../src/packs/plan.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as ReceivesOps from "../src/packs/receives-ops.ts";
import * as ReclaimOps from "../src/packs/reclaim-ops.ts";
import * as Protection from "../src/protection/protection.ts";
import * as Rules from "./fixtures/rules.ts";
import { ownRowsOf, rowsOf } from "./rows-of.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import type { Role } from "../src/repo/actions.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import * as OverlapsSql from "../src/overlaps/overlaps-sql.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import * as RepoSql from "../src/repo/repo-sql.ts";
import * as GitSql from "../src/git/git-sql.ts";
import * as StreamOps from "../src/inbox/stream/stream-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as MergeSql from "../src/merge/merge-sql.ts";
import * as ForksSql from "../src/forks/forks-sql.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import * as LfsSql from "../src/lfs/lfs-sql.ts";
import { handleRepoService } from "../src/service.ts";
import { wikiPort } from "../src/wiki/wiki-port.ts";
import type * as Wiki from "../src/wiki/wiki.ts";
import { addRepo } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import {
  MAX_OPEN_IMPORTS,
  PART,
  TOO_MANY_IMPORT_UPDATES,
} from "../src/imports/imports.ts";
import { NO_JOBS } from "./fixtures/jobs-fake.ts";
import { NO_PLANNER } from "./fixtures/planner-fake.ts";
import { NO_BEACON } from "./fixtures/beacon-fake.ts";
import { NO_CROSS_REFS, NO_PROJECTS } from "./fixtures/cross-refs-fake.ts";
import { NO_WEBHOOKS } from "./fixtures/webhooks-fake.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);
const TREE = "d".repeat(40);

const OWNER_ID = 11;
const OTHER_ID = 12;

const encoder = new TextEncoder();

function user(id: number, login: string): Principal {
  return {
    kind: "user",
    id,
    login,
    owner: null,
    chain: [],
    token: null,
    credential: { kind: "signed-in" },
    session: null,
    grantVersion: null,
  };
}

/** The Tenant as the Repo sees it: roles by account, a reservation, and every settle. */
interface Tenant {
  readonly settles: { reservationId?: string; bytes: number }[];
  /** Each reservation's bytes, in order. */
  readonly reserved: number[];
  /** Whether a push whose bytes are counted is held no room, as under 80% of the plan. */
  roomy: boolean;
  overLimit: boolean;
  role: Role | null;
  paths: readonly string[];
  /** The branches the caller's grant holds it to; none: any. */
  refs: readonly string[];
  /** The caller's own grant names `.githost/` (the Tenant's `hooks`). */
  /** Whom a required review counts the caller as (the Tenant's `countsAs`). */
  countsAs: { readonly accountId: number; readonly login: string } | null;
}

let next = 950;

/** A repository whose Domain has a fake Tenant, with refs; with `wikiOf`, that repository's wiki. */
async function repository(
  visibility: Repo.Visibility,
  refs: readonly (readonly [string, string])[] = [],
  wikiOf: number | null = null,
): Promise<{ name: string; repoId: number; tenant: Tenant }> {
  const repoId = next++;
  const name = "push-" + String(repoId) + (wikiOf === null ? "" : ".wiki");
  const tenant: Tenant = {
    settles: [],
    reserved: [],
    roomy: false,
    overLimit: false,
    role: "write",
    paths: [],
    refs: [],
    countsAs: null,
  };
  const stub = domain(repoId);
  await runInDurableObject(stub, (instance: RepoDomain) => {
    instance.ports = {
      beacon: NO_BEACON,
      ...(wikiOf === null
        ? {}
        : {
            wikis: {
              ...wikiPort(env),
              // What its repository is, whenever it's asked: nothing changed since it was made.
              state: async (parentId): Promise<Wiki.Sync> => ({
                parentId,
                version: 1,
                updatedAt: 0,
                name,
                ownerId: OWNER_ID,
                tenantId: OWNER_ID,
                visibility,
                state: "live",
                archived: false,
                hasWiki: true,
              }),
            },
          }),
      crossRefs: NO_CROSS_REFS,
      projectFacts: NO_PROJECTS,
      webhooks: NO_WEBHOOKS,
      forks: unusedForks,
      jobs: NO_JOBS,
      planner: NO_PLANNER,
      tenant: {
        roles: () => Promise.reject(new Error("no roles batch here")),
        role: async () => ({
          role: tenant.role,
          inside: tenant.role !== null,
          epoch: 1,
          refs:
            tenant.refs.length === 0
              ? []
              : [
                  {
                    accountId: OTHER_ID,
                    login: "other",
                    patterns: tenant.refs,
                  },
                ],
          paths:
            tenant.paths.length === 0
              ? []
              : [
                  {
                    accountId: OTHER_ID,
                    login: "other",
                    patterns: tenant.paths,
                  },
                ],
          countsAs: tenant.countsAs,
          named: false,
          blocked: false,
          cappedBy: null,
          version: null,
          ended: false,
          stopped: null,
          teams: [],
          shutOut: false,
          org: false,
        }),
        standing: () => Promise.reject(new Error("no standing reads here")),
        reserve: async (_t, r) => {
          tenant.reserved.push(r.bytes);
          return tenant.overLimit && r.deletes !== true
            ? {
                ok: false,
                reason: "over-limit",
                message: "acme is over its storage limit",
              }
            : {
                ok: true,
                reservationId:
                  tenant.roomy && r.counted === true
                    ? ""
                    : "res-" +
                      String(repoId) +
                      (tenant.reserved.length > 1
                        ? "-" + String(tenant.reserved.length)
                        : ""),
              };
        },
        countImages: () => Promise.resolve(),
        chargeCi: () => Promise.resolve(),
        addAgentCi: () => Promise.resolve(),
        places: () => Promise.reject(new Error("no places here")),
        admitCi: () => Promise.resolve({ ok: true as const }),
        settle: async (_t, s) => {
          tenant.settles.push({
            ...(s.reservationId === undefined
              ? {}
              : { reservationId: s.reservationId }),
            bytes: s.stored?.bytes ?? 0,
          });
        },
        deliver: async (_t, b) => ({
          acked: b.events.at(-1)?.seq ?? 0,
          refused: [],
        }),
        removeStatus: () => Promise.resolve(),
        audit: () => Promise.resolve(),
        isPublic: async () => true,
        unlist: async () => {},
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
        restore: async () => {},
        wikiOf: async () => null,
        markDeleted: async () => {},
        release: async () => {},
        move: async () => "moved" as const,
        siteAdmins: () => Promise.resolve({ owner: null, ids: [] }),
        whoAct: () => Promise.resolve(new Set()),
        peopleOf: () => Promise.resolve([]),
        askHearers: () =>
          Promise.resolve({ owner: null, saver: null, people: [] }),
        takenNames: async () => new Set<string>(),
        ids: async () => new Map<string, number>(),
        rename: () => Promise.resolve("renamed" as const),
        placeholders: () => Promise.resolve(new Map()),
        codeOwners: async () => ({ owner: null, ids: new Map() }),
        // The owner's login, for words that name the repository (a githost credential's refusal).
        authors: async () => new Map(),
        logins: async (ids) =>
          new Map(
            ids.filter((id) => id === OWNER_ID).map((id) => [id, "acme"]),
          ),
      },
    };
  });
  await addRepo(env.directory, {
    ownerId: OWNER_ID,
    owner: "acme",
    repoId,
    name,
  });
  const construct = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization: "Bearer " + construct,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: OWNER_ID,
      tenantId: OWNER_ID,
      name,
      visibility,
      wikiOf,
    }),
  });
  expect(made.status).toBe(201);
  await sql(repoId, (s) => {
    for (const [ref, oid] of refs)
      s.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, NULL)",
        ref,
        oid,
      );
  });
  return { name, repoId, tenant };
}

function domain(repoId: number): DurableObjectStub<RepoDomain> {
  return env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
}

async function sql<T>(
  repoId: number,
  f: (s: DurableObjectState["storage"]["sql"]) => T,
): Promise<T> {
  return runInDurableObject(
    domain(repoId),
    (_: RepoDomain, state: DurableObjectState) => f(state.storage.sql),
  );
}

/** What the repository's destinations have yet to be sent (ReplicationOps.pending), in seq order. */
async function pending(repoId: number): Promise<ReplicationOps.Pending[]> {
  return runInDurableObject(domain(repoId), (d: RepoDomain) => {
    const context = d.initContext(reads(env.directory));
    return context === undefined ? [] : ReplicationOps.pending(context);
  });
}

/**
 * Run the Domain's queue now, its scheduled messages too: alarms until nothing is left to claim, as
 * an alarm stops at the Domain's subrequest budget and the next one carries on. A message that
 * reschedules itself (ci/dispatch with no runner) is run once.
 */
async function drain(repoId: number): Promise<void> {
  await runInDurableObject(
    domain(repoId),
    async (instance: RepoDomain, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
      for (let i = 0; i < 20; i++) {
        await instance.alarm();
        const due = state.storage.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM actor_queue WHERE scheduled <= ?",
            Date.now(),
          )
          .one().n;
        if (due === 0) break;
      }
    },
  );
}

/** git's push claim, on a principal's seal or for no one. */
async function pushClaim(who: Principal | null): Promise<string> {
  if (who === null)
    return testSeal({
      iss: "git",
      key: TEST_KEYS.gitPrivate,
      sub: { kind: "service", purpose: "push", anonymous: true },
    });
  const seal = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: who,
  });
  return testSeal({
    iss: "git",
    key: TEST_KEYS.gitPrivate,
    sub: { kind: "service", purpose: "push", on: seal },
  });
}

/** The engine's receive-pack, answering `answer` (or what it makes of the call), and its calls. */
function fakeEngine(
  answer: (head: EngineReceiveHead) => ReceiveAnswer | Promise<ReceiveAnswer>,
): {
  engine: EnginePort;
  calls: { head: EngineReceiveHead; pack: string }[];
} {
  const calls: { head: EngineReceiveHead; pack: string }[] = [];
  const unused = (): Promise<never> =>
    Promise.reject(new Error("not a push's call"));
  return {
    calls,
    engine: {
      domain: {
        follow: async () => "unknown" as const,
        uploadPack: unused,
        code: unused,
        importPack: unused,
        receivePack: async (_, head, pack) => {
          calls.push({
            head,
            pack: pack === null ? "" : await new Response(pack).text(),
          });
          return await answer(head);
        },
      },
      service: { concat: unused },
      reader: {
        follow: async () => "unknown" as const,
        uploadPack: () => Promise.reject(new Error("not a reader call")),
      },
    },
  };
}

/** The engine's answer for a push it stored, with `tips` the new commits. */
function stored(
  head: EngineReceiveHead,
  more: Partial<Extract<ReceiveAnswer, { kind: "received" }>> = {},
): ReceiveAnswer {
  return {
    kind: "received",
    error: null,
    stored: true,
    objects: 3,
    bytes: 512,
    duplicates: 0,
    tips: head.commands
      .filter((c) => c.new !== ZERO_OID)
      .map((c) => ({ oid: c.new, kind: "commit", peeled: null })),
    used: head.scope.keys,
    commits: [],
    cut: { bottom: [], heads: head.commands.map((c) => c.new) },
    protected: head.commands
      .filter((c) => c.old !== ZERO_OID && c.new !== ZERO_OID)
      .map((c) => ({ ref: c.ref, forced: false, merges: false })),
    forgotten: [],
    ...more,
  };
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(encoder.encode(text));
      c.close();
    },
  });
}

async function push(
  claim: string,
  name: string,
  commands: ReceiveHead["commands"],
  engine: EnginePort,
  atomic = false,
  pushOptions: readonly string[] = [],
  declared: number | null = 2048,
  hooks?: HooksService,
  pack = "PACK the pushed objects",
  from: typeof env = env,
): Promise<unknown> {
  const head: ReceiveHead = {
    repo: { owner: "acme", name },
    commands,
    declared,
    options: {
      atomic,
      pushOptions: [...pushOptions],
      quiet: false,
      agent: "git/2.50",
    },
  };
  const { body } = frame(head, streamOf(pack));
  const res = await handleRepoService(
    new Request("https://repo/git/receive", {
      method: "POST",
      headers: { authorization: "Bearer " + claim },
      body: await new Response(body).arrayBuffer(),
    }),
    from,
    { engine, ...(hooks === undefined ? {} : { hooks }) },
  );
  expect(res.status).toBe(200);
  const lines = new TextDecoder()
    .decode(await res.arrayBuffer())
    .trim()
    .split("\n");
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0] ?? "null");
}

const OWNER = user(OWNER_ID, "acme");
const OTHER = user(OTHER_ID, "other");

/** The queue's own answer to a batch it took. */
const QUEUED = {
  metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
};

describe("RepoService POST /git/receive", () => {
  // A pack past MAX_DIRECT (256 KiB) is written to R2 at the receive's key before
  // the engine sees it, and every call of the engine after that can be made again.
  const LARGE = "P".repeat(300 * 1024);
  // Past a 5 MiB part, and every 8 bytes its own (its offset in base 36): a byte lost, doubled or
  // moved, at the prefix MAX_DIRECT read or at a part's edge, shows in the compare.
  const PATTERNED = Array.from({ length: (6 * 1024 * 1024) / 8 }, (_, i) =>
    i.toString(36).padStart(8, "0"),
  ).join("");

  it("writes a large pack to R2 first, and the engine reads it from there", async () => {
    const r = await repository("private");
    const { engine, calls } = fakeEngine((h) => stored(h));
    expect(
      await push(
        await pushClaim(OWNER),
        r.name,
        [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
        engine,
        false,
        [],
        null,
        undefined,
        PATTERNED,
      ),
    ).toEqual({
      report: { unpack: "ok", refs: [{ ref: "refs/heads/main", ok: true }] },
    });
    const call = calls[0];
    expect({ stored: call?.head.stored, pack: call?.pack }).toEqual({
      stored: true,
      pack: "",
    });
    const key = call?.head.key ?? "";
    expect(
      (await (await env.packs.get(`packs/${key}`))?.text()) === PATTERNED,
      "the R2 object is the pack, byte for byte",
    ).toBe(true);
    expect(
      await sql(r.repoId, (s) => ({
        packs: PacksSql.select(s).map((p) => p.key),
        garbage: s.exec("SELECT key FROM pack_garbage").toArray(),
      })),
    ).toEqual({ packs: [key], garbage: [] });
    await env.packs.delete(`packs/${key}`);
  });

  it("sends a small push of no declared length (githost.ai's edge drops it) straight to the engine", async () => {
    const r = await repository("private");
    const { engine, calls } = fakeEngine((h) => stored(h));
    await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
      engine,
      false,
      [],
      null,
    );
    expect({ stored: calls[0]?.head.stored, pack: calls[0]?.pack }).toEqual({
      stored: false,
      pack: "PACK the pushed objects",
    });
    expect(
      await sql(r.repoId, (s) =>
        s.exec("SELECT upload_id FROM receives").toArray(),
      ),
    ).toEqual([]);
  });

  it("garbages a large pack the engine refused, which is in R2 whatever it answered", async () => {
    const r = await repository("private");
    const { engine, calls } = fakeEngine((h) => ({
      ...stored(h),
      stored: false,
      error: "missing object",
    }));
    await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
      engine,
      false,
      [],
      null,
      undefined,
      LARGE,
    );
    const key = calls[0]?.head.key ?? "";
    expect(
      await sql(r.repoId, (s) => ({
        packs: PacksSql.select(s).length,
        garbage: s.exec("SELECT key FROM pack_garbage").toArray(),
      })),
    ).toEqual({ packs: 0, garbage: [{ key }] });
    await env.packs.delete(`packs/${key}`);
  });

  /** What a queue's sendBatch answers, for a spy standing in for it. */
  it("refuses a push holding githost credentials whole, kept nowhere, and has them revoked by queue (secret scanning)", async () => {
    const r = await repository("public");
    const sent: unknown[] = [];
    const queue = env.CredentialLeakedQueue;
    const spy = vi
      .spyOn(queue, "sendBatch")
      .mockImplementation(async (messages) => {
        sent.push(...[...messages].map((m) => m.body));
        return QUEUED;
      });
    onTestFinished(() => spy.mockRestore());
    const H1 = "1".repeat(64);
    const H2 = "2".repeat(64);
    const { engine } = fakeEngine((h) =>
      stored(h, {
        error: "this write holds githost credentials (2 found)",
        stored: false,
        tokens: [
          {
            account: 9401,
            hash: H1,
            object: B,
            commit: A,
            path: "config/env.txt",
            line: 2,
          },
          { account: 9402, hash: H2, object: A, commit: A },
        ],
      }),
    );
    const answer = await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
      engine,
    );
    // As GitHub's push protection refuses one (GH013): a block per token, its location, and a URL its pusher may
    // allow it at, each with a placeholder of its own.
    const report = (answer as { report: { refs: unknown; messages: string[] } })
      .report;
    expect(report.refs).toEqual([
      {
        ref: "refs/heads/main",
        error: "push declined due to repository rule violations",
      },
    ]);
    const words = report.messages;
    expect(words.slice(0, 8)).toEqual([
      "error: GH013: Repository rule violations found for refs/heads/main.",
      "",
      "- GITHOST PUSH PROTECTION",
      "  —————————————————————————————————————————",
      "    Resolve the following violations before pushing again",
      "",
      "    - Push cannot contain secrets",
      "",
    ]);
    expect(words).toContain(`         - commit: ${A.slice(0, 9)}`);
    expect(words).toContain("           path: config/env.txt:2");
    const unblock = words.filter((w) =>
      w.includes(`/acme/${r.name}/security/secret-scanning/unblock-secret/`),
    );
    expect(unblock).toHaveLength(2);
    // Which kinds are being revoked, and that a computer's key isn't: the push names no token's kind.
    expect(words.slice(-2)).toEqual([
      "      If it's a live ghp_, github_pat_, gho_, ghu_, ghr_ or gha_ token, it's being revoked.",
      "      If it's a computer's key (ghn_), it still works: end it by running `githost-runner leave` on that computer.",
    ]);
    const placeholders = unblock.map((w) => w.split("/").at(-1) ?? "");
    for (const p of placeholders) expect(p).toMatch(/^[0-9A-Za-z]{27}$/);
    // The pusher alone takes a placeholder's bypass, with GitHub's reason; anyone else hears 404.
    const bypass = async (who: Principal, body: unknown) =>
      domain(r.repoId).fetch(
        "https://repo.local/secret-scanning/push-protection-bypasses",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${await testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: who })}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        },
      );
    const first = placeholders[0] ?? "";
    expect(
      (await bypass(OTHER, { reason: "used_in_tests", placeholder_id: first }))
        .status,
    ).toBe(404);
    expect(
      (await bypass(OWNER, { reason: "because", placeholder_id: first }))
        .status,
    ).toBe(422);
    const taken = await bypass(OWNER, {
      reason: "used_in_tests",
      placeholder_id: first,
    });
    expect(taken.status).toBe(200);
    const takenBody = await taken.json<Record<string, unknown>>();
    expect(takenBody["reason"]).toBe("used_in_tests");
    expect(takenBody["token_type"]).toBe("githost_token");
    expect(
      Date.parse(String(takenBody["expire_at"])) - Date.now(),
    ).toBeGreaterThan(2.9 * 60 * 60 * 1000);
    // The pusher's next push carries that token's hash to the engine, which lets it through; push protection on.
    // (A head this test doesn't look at below: the engine's answer here is the fake's, not a real push's.)
    const again = fakeEngine((h) => stored(h, {}));
    await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: "refs/heads/again", old: ZERO_OID, new: A }],
      again.engine,
    );
    const rule = again.calls[0]?.head.tokens;
    expect(rule?.report).toBe(false);
    expect(rule?.allow).toHaveLength(1);
    expect([H1, H2]).toContain(rule?.allow[0]);
    // One message a holder, hashes only; a public repository is named to each.
    expect(sent).toEqual([
      {
        kind: "credential-leaked",
        accountId: 9401,
        hashes: [H1],
        where: `in a push to acme/${r.name}`,
        kept: false,
      },
      {
        kind: "credential-leaked",
        accountId: 9402,
        hashes: [H2],
        where: `in a push to acme/${r.name}`,
        kept: false,
      },
    ]);
    expect(
      await sql(r.repoId, (s) => RefsSql.select(s, "refs/heads/main")),
    ).toBeUndefined();
  });

  it("refuses a push for another service's key, says where to end it, and lets its pusher through once allowed", async () => {
    const r = await repository("public");
    const spy = vi.spyOn(env.CredentialLeakedQueue, "sendBatch");
    onTestFinished(() => spy.mockRestore());
    const hash = "c".repeat(64);
    const refused = fakeEngine((h) => ({
      ...stored(h, {}),
      error: "this push holds other services' keys (1 found)",
      stored: false,
      outside_found: [
        {
          type: "npm_access_token",
          hash,
          object: A,
          commit: A,
          path: ".npmrc",
          line: 2,
        },
      ],
    }));
    const out = await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
      refused.engine,
    );
    expect(refused.calls[0]?.head.tokens?.outside).toBe(true);
    const words = JSON.stringify(out);
    expect(words).toContain("GH013");
    expect(words).toContain("—— npm Access Token ——");
    expect(words).toContain("path: .npmrc:2");
    expect(words).toContain("https://www.npmjs.com/settings/~/tokens");
    expect(words).not.toContain("being revoked");
    expect(spy).not.toHaveBeenCalled();
    const placeholder = /unblock-secret\/([0-9A-Za-z]{27})/.exec(words)?.[1];
    const taken = await domain(r.repoId).fetch(
      "https://repo.local/secret-scanning/push-protection-bypasses",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${await testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: OWNER })}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          reason: "used_in_tests",
          placeholder_id: placeholder,
        }),
      },
    );
    expect(await taken.json()).toMatchObject({
      token_type: "npm_access_token",
    });
    const again = fakeEngine((h) => stored(h, {}));
    await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: "refs/heads/again", old: ZERO_OID, new: A }],
      again.engine,
    );
    expect(again.calls[0]?.head.tokens?.allow).toEqual([hash]);
  });

  it("refuses a pull request whose title or description, given with the push, holds a key (githost#1168)", async () => {
    const r = await repository("public", [["refs/heads/main", A]]);
    const KEY = "sk_live_" + "aB3dE5fG7hJ9kLmNpQrStUvW";
    const propose = async (options: readonly string[]) =>
      JSON.stringify(
        await push(
          await pushClaim(OWNER),
          r.name,
          [{ ref: "refs/for/main", old: ZERO_OID, new: B }],
          fakeEngine((h) => stored(h, { commits: [B] })).engine,
          false,
          options,
        ),
      );
    for (const [option, where] of [
      [`title=${KEY}`, "its title line 1"],
      [`description=Use ${KEY}`, "its description line 1"],
    ] as const) {
      const said = await propose([option]);
      expect(said).toContain(`Stripe API Key in ${where}`);
      expect(said).toContain("/security/secret-scanning/unblock-secret/");
      expect(said).not.toContain(KEY.slice(8));
    }
    expect(await propose(["title=Fine"])).toContain("Opened pull request #1");
    const updated = await propose([`description=Use ${KEY}`]);
    expect(updated).toContain("Stripe API Key in its description");
    // A title goes nowhere once it's open, so it stops nothing.
    expect(await propose([`title=${KEY}`])).toContain("Updated pull request");
    // Pushed with a branch, atomically: neither goes in.
    const both = JSON.stringify(
      await push(
        await pushClaim(OWNER),
        r.name,
        [
          { ref: "refs/heads/side", old: ZERO_OID, new: B },
          { ref: "refs/for/main%topic=cards", old: ZERO_OID, new: B },
        ],
        fakeEngine((h) => stored(h, { commits: [B] })).engine,
        true,
        [`title=${KEY}`],
      ),
    );
    expect(both).toContain("Stripe API Key in its title");
    const side = await sql(r.repoId, (s) =>
      s
        .exec("SELECT name FROM refs WHERE name = ?", "refs/heads/side")
        .toArray(),
    );
    expect(side).toEqual([]);
  });

  it("with push protection off (security_and_analysis), lands a push holding a githost token and still has it revoked", async () => {
    const r = await repository("public");
    const sent: unknown[] = [];
    const spy = vi
      .spyOn(env.CredentialLeakedQueue, "sendBatch")
      .mockImplementation(async (messages) => {
        sent.push(...[...messages].map((m) => m.body));
        return QUEUED;
      });
    onTestFinished(() => spy.mockRestore());
    const edited = await domain(r.repoId).fetch("https://repo.local/", {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${await testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: OWNER })}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        settings: { secretScanningPushProtection: false },
      }),
    });
    expect(edited.status).toBe(200);
    const H = "5".repeat(64);
    // The engine, told to report, answers the token without refusing (no error).
    const { engine, calls } = fakeEngine((h) =>
      stored(h, {
        tokens: [
          {
            account: 9401,
            hash: H,
            object: B,
            commit: A,
            path: "a.txt",
            line: 2,
          },
        ],
      }),
    );
    const answer = await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
      engine,
    );
    expect(calls[0]?.head.tokens).toEqual({
      allow: [],
      report: true,
      outside: true,
    });
    expect(JSON.stringify(answer)).not.toContain("GH013");
    expect(
      (await sql(r.repoId, (s) => RefsSql.select(s, "refs/heads/main")))?.oid,
    ).toBe(A);
    expect(sent).toEqual([
      {
        kind: "credential-leaked",
        accountId: 9401,
        hashes: [H],
        where: `in a push to acme/${r.name}`,
        kept: true,
      },
    ]);
  });

  it("keeps no githost token whose revocation couldn't be queued: no unblock URL, and neither a bypass nor push protection off lets it land", async () => {
    const r = await repository("public");
    const queue = vi.spyOn(env.CredentialLeakedQueue, "sendBatch");
    onTestFinished(() => queue.mockRestore());
    const down = () => queue.mockRejectedValue(new Error("queue down"));
    const up = () => queue.mockResolvedValue(QUEUED);
    const token = {
      account: 9401,
      hash: "6".repeat(64),
      object: B,
      commit: A,
      path: "a.txt",
      line: 2,
    };
    const update = [{ ref: "refs/heads/main", old: ZERO_OID, new: A }];
    const pushing = async (answer: Parameters<typeof stored>[1]) => {
      const { engine, calls } = fakeEngine((h) => stored(h, answer));
      const said = JSON.stringify(
        await push(await pushClaim(OWNER), r.name, update, engine),
      );
      return { said, rule: calls[0]?.head.tokens };
    };
    const refused = {
      error: "this write holds githost credentials (1 found)",
      stored: false,
      tokens: [token],
    };
    const main = () =>
      sql(r.repoId, (s) => RefsSql.select(s, "refs/heads/main"));
    const placeholders = () =>
      sql(r.repoId, (s) =>
        s
          .exec<{ placeholder: string }>(
            "SELECT placeholder FROM push_bypasses",
          )
          .toArray()
          .map((p) => p.placeholder),
      );
    const asOwner = async (method: string, path: string, body: unknown) =>
      (
        await domain(r.repoId).fetch("https://repo.local" + path, {
          method,
          headers: {
            Authorization: `Bearer ${await testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: OWNER })}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        })
      ).status;

    // Refused, and not queued: nothing to allow it by yet.
    down();
    const unsent = await pushing(refused);
    expect(unsent.said).toContain("GH013");
    expect(unsent.said).not.toContain("unblock-secret");
    expect(await placeholders()).toEqual([]);

    // Queued: the pusher takes its bypass. The queue is down again at the bypassed push, which isn't kept.
    up();
    expect((await pushing(refused)).said).toContain("unblock-secret");
    const [placeholder] = await placeholders();
    expect(
      await asOwner("POST", "/secret-scanning/push-protection-bypasses", {
        reason: "used_in_tests",
        placeholder_id: placeholder,
      }),
    ).toBe(200);
    down();
    const bypassed = await pushing({ tokens: [token] });
    expect(bypassed.rule).toEqual({
      allow: [token.hash],
      report: false,
      outside: true,
    });
    expect(bypassed.said).toContain("couldn't be sent to be revoked");
    expect(await main()).toBeUndefined();

    // The same with push protection off.
    expect(
      await asOwner("PATCH", "/", {
        settings: { secretScanningPushProtection: false },
      }),
    ).toBe(200);
    const off = await pushing({ tokens: [token] });
    expect(off.rule?.report).toBe(true);
    expect(off.said).toContain("couldn't be sent to be revoked");
    expect(await main()).toBeUndefined();

    // Queued, it lands.
    up();
    await pushing({ tokens: [token] });
    expect((await main())?.oid).toBe(A);
  });

  it("prunes untaken placeholders past a day and taken bypasses past their expiry, a bounded number each, through the expiry index", async () => {
    const r = await repository("public");
    const now = Date.now();
    const kept = await sql(r.repoId, (s) => {
      const add = (
        placeholder: string,
        createdAt: number,
        expireAt: number | null,
      ) =>
        s.exec(
          "INSERT INTO push_bypasses (placeholder, hash, pusher, created_at, reason, bypassed_at, expire_at) VALUES (?, ?, 1, ?, ?, ?, ?)",
          placeholder,
          "7".repeat(64),
          createdAt,
          expireAt === null ? null : "used_in_tests",
          expireAt === null ? null : createdAt,
          expireAt,
        );
      for (let i = 0; i < 40; i++) add(`fresh${String(i)}`, now - 1000, null);
      for (let i = 0; i < 20; i++)
        add(`old${String(i)}`, now - PLACEHOLDER_MS - 1000, null);
      for (let i = 0; i < 20; i++)
        add(`expired${String(i)}`, now - 5 * 3600_000, now - 1000);
      add("live", now - 1000, now + 3600_000);
      SecretScanningSql.prune(s, now);
      return s
        .exec<{ placeholder: string }>("SELECT placeholder FROM push_bypasses")
        .toArray()
        .map((p) => p.placeholder.replace(/[0-9]+$/, ""));
    });
    const count = (kind: string) => kept.filter((k) => k === kind).length;
    expect([
      count("fresh"),
      count("old"),
      count("expired"),
      count("live"),
    ]).toEqual([40, 4, 4, 1]);
    // Each half reads through push_bypasses_expiry, never the whole table.
    const plans = await sql(r.repoId, (s) =>
      [
        "SELECT placeholder FROM push_bypasses WHERE expire_at IS NULL AND created_at < 0 LIMIT 1",
        "SELECT placeholder FROM push_bypasses WHERE expire_at < 0 LIMIT 1",
      ].map((q) =>
        s
          .exec<{ detail: string }>("EXPLAIN QUERY PLAN " + q)
          .toArray()
          .map((p) => p.detail)
          .join("; "),
      ),
    );
    for (const plan of plans) expect(plan).toContain("push_bypasses_expiry");
  });

  it("names a private repository only to the holder who pushed: anyone else hears it was a repository on githost", async () => {
    const r = await repository("private");
    const sent: unknown[] = [];
    const spy = vi
      .spyOn(env.CredentialLeakedQueue, "sendBatch")
      .mockImplementation(async (messages) => {
        sent.push(...[...messages].map((m) => m.body));
        return QUEUED;
      });
    onTestFinished(() => spy.mockRestore());
    const H1 = "3".repeat(64);
    const H2 = "4".repeat(64);
    const { engine } = fakeEngine((h) =>
      stored(h, {
        error: "this write holds githost credentials (2 found)",
        stored: false,
        tokens: [
          { account: 9401, hash: H1, object: B, commit: A, path: "a.txt" },
          { account: OWNER_ID, hash: H2, object: B, commit: A, path: "a.txt" },
        ],
      }),
    );
    await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
      engine,
    );
    expect(sent).toEqual([
      {
        kind: "credential-leaked",
        accountId: 9401,
        hashes: [H1],
        where: "in a push to a repository on githost",
        kept: false,
      },
      {
        kind: "credential-leaked",
        accountId: OWNER_ID,
        hashes: [H2],
        where: `in a push to acme/${r.name}`,
        kept: false,
      },
    ]);
  });

  it("tells a holder which of their own agents pushed the token", async () => {
    const r = await repository("private");
    const sent: unknown[] = [];
    const spy = vi
      .spyOn(env.CredentialLeakedQueue, "sendBatch")
      .mockImplementation(async (messages) => {
        sent.push(...[...messages].map((m) => m.body));
        return QUEUED;
      });
    onTestFinished(() => spy.mockRestore());
    const H1 = "5".repeat(64);
    const H2 = "6".repeat(64);
    const { engine } = fakeEngine((h) =>
      stored(h, {
        error: "this write holds githost credentials (2 found)",
        stored: false,
        tokens: [
          { account: OWNER_ID, hash: H1, object: B, commit: A, path: "a.txt" },
          { account: 9401, hash: H2, object: B, commit: A, path: "a.txt" },
        ],
      }),
    );
    await push(
      await pushClaim({
        kind: "agent",
        id: 2 ** 40 + 5,
        login: "mona/scout",
        owner: OWNER_ID,
        chain: [OWNER_ID],
        token: null,
        credential: { kind: "session" },
        session: "sess-1",
        grantVersion: 2,
      }),
      r.name,
      [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
      engine,
    );
    expect(sent).toEqual([
      {
        kind: "credential-leaked",
        accountId: OWNER_ID,
        hashes: [H1],
        where: "in a push by scout to a repository on githost",
        kept: false,
      },
      {
        kind: "credential-leaked",
        accountId: 9401,
        hashes: [H2],
        where: "in a push to a repository on githost",
        kept: false,
      },
    ]);
  });

  it("aborts the upload of a push its client left mid-pack, swept at the next start", async () => {
    // RepoService's own abort goes with an invocation its client cancelled: the receive owns the
    // upload, and its expiry ends it.
    const r = await repository("private");
    const key = `${String(r.repoId)}/1-abandoned.pack`;
    const upload = await env.packs.createMultipartUpload(`packs/${key}`);
    await upload.uploadPart(1, "a part, then the client went away");
    await sql(r.repoId, (s) => {
      PacksSql.insertReceive(s, {
        id: "abandoned",
        packKey: key,
        reservation: "r-abandoned",
        exp: Date.now() - 1,
        sealHash: null,
        startedAt: Date.now() - 60_000,
        reserved: 0,
        uploadId: upload.uploadId,
      });
      ReceivesOps.sweepReceives(s, Date.now());
    });
    await drain(r.repoId);
    // An aborted upload takes no more parts.
    await expect(
      env.packs
        .resumeMultipartUpload(`packs/${key}`, upload.uploadId)
        .uploadPart(9, "probe"),
    ).rejects.toThrow();
    expect(
      await sql(r.repoId, (s) =>
        s.exec("SELECT key FROM pack_garbage").toArray(),
      ),
    ).toEqual([{ key }]);
  });

  it("queues nothing ahead for a receive, and sweeps a page of expired ones at a start", async () => {
    const r = await repository("private");
    const receive = (id: string, exp: number) => ({
      id,
      packKey: `${String(r.repoId)}/${id}.pack`,
      reservation: "",
      exp,
      sealHash: null,
      startedAt: exp - 60_000,
    });
    const now = Date.now();
    // Two more than one sweep takes.
    const lapsed = Array.from(
      { length: ReceivesOps.RECEIVES_SWEPT + 2 },
      (_, i) => {
        const exp = now - 1_000 + i;
        return { id: PacksSql.receiveId(exp), exp };
      },
    );
    const live = PacksSql.receiveId(now + 60_000);
    const queued = await sql(r.repoId, (s) => {
      s.exec("DELETE FROM actor_queue");
      PacksSql.insertReceive(s, receive(live, now + 60_000));
      ReceivesOps.sweepReceives(s, now);
      const none = waitingIn(s);
      for (const { id, exp } of lapsed.toReversed())
        PacksSql.insertReceive(s, receive(id, exp));
      ReceivesOps.sweepReceives(s, now);
      // Swept again before any ran: each joins the one queued already.
      ReceivesOps.sweepReceives(s, now);
      return { none, page: waitingIn(s) };
    });
    expect(queued.none).toEqual([]);
    expect(queued.page).toEqual(
      lapsed
        .slice(0, ReceivesOps.RECEIVES_SWEPT)
        .map(({ id }) => ({ type: "packs/receive-expire", id })),
    );
    await drain(r.repoId);
    expect(
      await sql(r.repoId, (s) =>
        s
          .exec<{ id: string }>("SELECT id FROM receives ORDER BY exp")
          .toArray()
          .map((x) => x.id),
      ),
    ).toEqual([...lapsed.slice(-2).map((x) => x.id), live]);
  });

  it("keeps the pushes open as packs/24 runs, by the ids their clients hold, and writes one row for a new one", async () => {
    const stub = env.RepoDomain.getByName("receives-one-row");
    await runInDurableObject(stub, (_: RepoDomain, state) => {
      const s = state.storage.sql;
      applyAspectMigrations(state.storage, [
        ...QueueSql.migrations,
        ...PacksSql.rootsLogMigrations,
        ...PacksSql.migrations.filter((m) => m.version < 24),
      ]);
      const open = {
        id: crypto.randomUUID(),
        packKey: "1/staged.pack",
        reservation: "r7",
        exp: Date.now() + 60_000,
        sealHash: "hash",
        startedAt: 5,
        reserved: 9,
        listed: ["1/a.pack", "1/b.pack"],
        uploadId: "upload",
        stagedBy: 3,
      };
      PacksSql.insertReceive(s, open);
      const was = s.exec("SELECT * FROM receives").toArray();
      applyAspectMigrations(state.storage, PacksSql.migrations);
      expect(s.exec("SELECT * FROM receives").toArray()).toEqual(was);
      const { stagedBy, ...taken } = open;
      expect(stagedBy).toBe(3);
      expect(PacksSql.takeReceive(s, open.id)).toEqual(taken);
      const written = s.exec(
        "INSERT INTO receives (id, pack_key, reservation, exp) VALUES (?, 'k', '', 1)",
        PacksSql.receiveId(1),
      ).rowsWritten;
      expect(written).toBe(1);
    });
  });

  it("calls the engine again after a cut, a large pack from R2 and a small one from what it holds", async () => {
    for (const pack of [LARGE, "PACK small"]) {
      const r = await repository("private");
      let cuts = 1;
      const { engine, calls } = fakeEngine((h) => {
        if (cuts-- > 0)
          throw new Error("Durable Object reset because its code was updated.");
        return stored(h);
      });
      expect(
        await push(
          await pushClaim(OWNER),
          r.name,
          [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
          engine,
          false,
          [],
          pack === LARGE ? null : pack.length,
          undefined,
          pack,
        ),
      ).toEqual({
        report: { unpack: "ok", refs: [{ ref: "refs/heads/main", ok: true }] },
      });
      const sent = pack === LARGE ? "" : pack;
      expect(calls.map((c) => c.pack)).toEqual([sent, sent]);
      await env.packs.delete(`packs/${calls[0]?.head.key ?? ""}`);
    }
  });

  it("commits a push whose claim expired while its pack uploaded, and only on that claim", async () => {
    const r = await repository("private");
    // git's claim lives 1 s here; the pack moves the clock past that and the 5 s skew together.
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: OWNER,
    });
    const short = await testSeal({
      iss: "git",
      key: TEST_KEYS.gitPrivate,
      sub: { kind: "service", purpose: "push", on: seal },
      expMs: 1_000,
    });
    const other = await testSeal({
      iss: "git",
      key: TEST_KEYS.gitPrivate,
      sub: { kind: "service", purpose: "push", on: seal },
      expMs: -10_000,
    });
    let late: number | undefined;
    const { engine } = fakeEngine((h) => stored(h));
    const slow: EnginePort = {
      ...engine,
      domain: {
        ...engine.domain,
        receivePack: async (access, head, pack) => {
          vi.setSystemTime(Date.now() + 7_000);
          // Another expired claim, naming this receive, isn't let in late.
          const [row] = await sql(r.repoId, (q) =>
            q.exec<{ id: string }>("SELECT id FROM receives").toArray(),
          );
          if (row === undefined) throw new Error("no receive");
          const res = await domain(r.repoId).fetch(
            "https://repo/git/receive/commit",
            {
              method: "POST",
              headers: {
                authorization: "Bearer " + other,
                "content-type": "application/json",
                "x-githost-receive": row.id,
              },
              body: "{}",
            },
          );
          late = res.status;
          await res.arrayBuffer();
          return engine.domain.receivePack(access, head, pack);
        },
      },
    };
    expect(
      await push(
        short,
        r.name,
        [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
        slow,
      ),
    ).toEqual({
      report: { unpack: "ok", refs: [{ ref: "refs/heads/main", ok: true }] },
    });
    expect(late).toBe(401);
  });

  it("reserves what the client declared (a chunked push a guess, not the cap), and sizes the window to it", async () => {
    const r = await repository("private");
    const { engine } = fakeEngine((h) => stored(h));
    const claim = await pushClaim(OWNER);
    const exps: number[] = [];
    const grantsLeft: number[] = [];
    const watched: EnginePort = {
      ...engine,
      domain: {
        ...engine.domain,
        receivePack: async (access, head, pack) => {
          grantsLeft.push((sealExpiry(head.grant) ?? Infinity) - Date.now());
          const [row] = await sql(r.repoId, (q) =>
            q
              .exec<{
                exp: number;
                started_at: number;
              }>("SELECT exp, started_at FROM receives")
              .toArray(),
          );
          if (row !== undefined) exps.push(row.exp - row.started_at);
          return engine.domain.receivePack(access, head, pack);
        },
      },
    };
    const branch = (ref: string) => [
      { ref: "refs/heads/" + ref, old: ZERO_OID, new: A },
    ];
    await push(claim, r.name, branch("a"), watched, false, [], 2048);
    await push(claim, r.name, branch("b"), watched, false, [], null);
    await push(claim, r.name, branch("c"), watched, false, [], 1 << 30);
    expect(r.tenant.reserved).toEqual([
      2048,
      UNDECLARED_PUSH_BYTES,
      MAX_PUSH_BYTES,
    ]);
    // 10 minutes for a small push; a chunked or capped one as long as the cap takes at 256 kbit/s.
    expect(exps).toEqual([600_000, 3_200_000, 3_200_000]);
    // The grant stays a call's: the engine refuses one lasting past 10 minutes (grants.ts).
    expect(grantsLeft.every((ms) => ms > 0 && ms <= 600_000)).toBe(true);
    expect(pushWindowMs(null)).toBe(3_200_000);
    expect(pushReservation(0)).toBe(UNDECLARED_PUSH_BYTES);
  });

  it("reports a deletion of a ref already gone ok, with git's warning, moving and logging nothing", async () => {
    const r = await repository("private", [["refs/heads/main", A]]);
    const { engine } = fakeEngine((h) => stored(h));
    const got = (await push(
      await pushClaim(OWNER),
      r.name,
      [
        { ref: "refs/heads/gone", old: ZERO_OID, new: ZERO_OID },
        { ref: "refs/heads/topic", old: ZERO_OID, new: B },
      ],
      engine,
    )) as { report: { refs: unknown[]; messages?: string[] } };
    expect(got.report.refs).toEqual(
      expect.arrayContaining([
        { ref: "refs/heads/gone", ok: true },
        { ref: "refs/heads/topic", ok: true },
      ]),
    );
    expect(got.report.messages).toContain(
      "warning: deleting a non-existent ref",
    );
    // Alone, too: the push isn't refused for having nothing else to do.
    const alone = (await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: "refs/heads/gone", old: ZERO_OID, new: ZERO_OID }],
      engine,
    )) as { report: { refs: unknown[] } };
    expect(alone.report.refs).toEqual([{ ref: "refs/heads/gone", ok: true }]);
    const log = await sql(r.repoId, (q) =>
      q
        .exec<{ ref: string }>("SELECT ref FROM ref_log")
        .toArray()
        .map((x) => x.ref),
    );
    expect(log).toEqual(["refs/heads/topic"]);
    // A ref that is there is still checked: zero to zero against topic is stale.
    const stale = JSON.stringify(
      await push(
        await pushClaim(OWNER),
        r.name,
        [{ ref: "refs/heads/topic", old: ZERO_OID, new: ZERO_OID }],
        engine,
      ),
    );
    expect(stale).toContain('"error"');
  });

  it("reserves the rest when a pack is stored bigger than its start reserved, and refuses it whole past the storage left", async () => {
    const r = await repository("private");
    const big = UNDECLARED_PUSH_BYTES + 1000;
    const claim = await pushClaim(OWNER);
    const branch = (ref: string) => [
      { ref: "refs/heads/" + ref, old: ZERO_OID, new: A },
    ];
    const { engine } = fakeEngine((h) => stored(h, { bytes: big }));
    expect(
      await push(claim, r.name, branch("a"), engine, false, [], null),
    ).toEqual({
      report: { unpack: "ok", refs: [{ ref: "refs/heads/a", ok: true }] },
    });
    expect(r.tenant.reserved).toEqual([UNDECLARED_PUSH_BYTES, 1000]);
    // The whole pack is charged; the second hold is released.
    await drain(r.repoId);
    expect(r.tenant.settles.map((x) => x.bytes)).toEqual([big, big]);

    const { engine: refusing } = fakeEngine((h) => {
      r.tenant.overLimit = true;
      return stored(h, { bytes: big });
    });
    expect(
      await push(claim, r.name, branch("b"), refusing, false, [], null),
    ).toEqual({
      report: {
        unpack: "acme is over its storage limit",
        refs: [{ ref: "refs/heads/b", error: "storage limit" }],
      },
    });
    expect(
      await sql(r.repoId, (s) => ({
        b: RefsSql.select(s, "refs/heads/b"),
        garbage: s.exec("SELECT reason FROM pack_garbage").toArray(),
      })),
    ).toEqual({ b: undefined, garbage: [{ reason: "storage limit" }] });
  });

  it("refuses to delete the default branch, that ref alone, even the owner's", async () => {
    const r = await repository("private", [
      ["refs/heads/main", A],
      ["refs/heads/topic", B],
    ]);
    const { engine } = fakeEngine((h) => stored(h));
    const got = (await push(
      await pushClaim(OWNER),
      r.name,
      [
        { ref: "refs/heads/main", old: A, new: ZERO_OID },
        { ref: "refs/heads/topic", old: B, new: ZERO_OID },
      ],
      engine,
    )) as { report: { unpack: string; refs: unknown[] } };
    expect(got.report.unpack).toBe("ok");
    expect(got.report.refs).toEqual([
      {
        ref: "refs/heads/main",
        error: "refusing to delete the current branch: refs/heads/main",
      },
      { ref: "refs/heads/topic", ok: true },
    ]);
    expect(
      await sql(r.repoId, (s) => ({
        main: RefsSql.select(s, "refs/heads/main")?.oid,
        topic: RefsSql.select(s, "refs/heads/topic"),
      })),
    ).toEqual({ main: A, topic: undefined });
  });

  it("refuses a ref name git wouldn't accept, that ref alone", async () => {
    const r = await repository("private");
    const { engine } = fakeEngine((h) => stored(h));
    const claim = await pushClaim(OWNER);
    expect(
      await push(
        claim,
        r.name,
        [
          { ref: "refs/heads/a..b", old: ZERO_OID, new: A },
          { ref: "refs/heads/ok", old: ZERO_OID, new: A },
        ],
        engine,
      ),
    ).toEqual({
      report: {
        unpack: "ok",
        refs: [
          { ref: "refs/heads/a..b", error: "funny refname" },
          { ref: "refs/heads/ok", ok: true },
        ],
      },
    });
    // A name is shorter than 1024 bytes, counted in UTF-8 as git and main's wire crate count it.
    const named = (n: number, ch = "x") =>
      "refs/heads/" + ch.repeat(n - "refs/heads/".length);
    const long = [named(1023), named(1024), "refs/heads/" + "é".repeat(507)];
    expect(
      await push(
        claim,
        r.name,
        long.map((ref) => ({ ref, old: ZERO_OID, new: A })),
        engine,
      ),
    ).toEqual({
      report: {
        unpack: "ok",
        refs: [
          { ref: long[0], ok: true },
          { ref: long[1], error: "funny refname" },
          { ref: long[2], error: "funny refname" },
        ],
      },
    });
  });

  it("refuses a push to refs/archive/*, which the server keeps, even the owner's", async () => {
    const r = await repository("private");
    const { engine } = fakeEngine((h) => stored(h));
    expect(
      await push(
        await pushClaim(OWNER),
        r.name,
        [
          { ref: "refs/archive/main/1", old: ZERO_OID, new: A },
          { ref: "refs/heads/ok", old: ZERO_OID, new: A },
        ],
        engine,
      ),
    ).toEqual({
      report: {
        unpack: "ok",
        refs: [
          {
            ref: "refs/archive/main/1",
            error: "refs/archive/* is kept by the server",
          },
          { ref: "refs/heads/ok", ok: true },
        ],
      },
    });
  });

  it("keeps the first line of what a push brought beside it in the log, as the engine read it", async () => {
    const r = await repository("private");
    const { engine } = fakeEngine((h) =>
      stored(h, {
        tips: [
          { oid: A, kind: "commit", peeled: null, subject: "Show the tides" },
        ],
      }),
    );
    await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
      engine,
    );
    expect(
      await sql(r.repoId, (s) =>
        s.exec("SELECT ref, title FROM ref_log ORDER BY seq").toArray(),
      ),
    ).toEqual([{ ref: "refs/heads/main", title: "Show the tides" }]);
  });

  it("bounds what one push fans out to: a push of many tags records none for them, and says so", async () => {
    const r = await repository("private");
    const { engine } = fakeEngine((h) => stored(h));
    const claim = await pushClaim(OWNER);
    const tags = ["v1", "v2", "v3", "v4"].map((t) => ({
      ref: "refs/tags/" + t,
      old: ZERO_OID,
      new: A,
    }));
    const pushed = await push(
      claim,
      r.name,
      [{ ref: "refs/heads/main", old: ZERO_OID, new: B }, ...tags],
      engine,
    );
    expect(pushed).toMatchObject({
      report: {
        unpack: "ok",
        messages: [
          "githost: 4 tags in this push got no events (no webhooks, workflows or feed entries): a push of more than 3 tags creates none for its tags",
        ],
      },
    });
    expect(
      await sql(
        r.repoId,
        (s) =>
          s
            .exec<{ n: number }>(
              "SELECT count(*) AS n FROM repo_events WHERE type = 'refs.pushed'",
            )
            .one().n,
      ),
    ).toBe(1);
    // Tags made need no word; tags moved or deleted do, once for them all: their earlier events
    // name what they pointed at (feed_replaced).
    const told = async () =>
      (await pending(r.repoId)).filter((p) =>
        p.event.includes("repo/tags-replaced"),
      ).length;
    expect(await told()).toBe(0);
    // And the pusher hears until when the old commits are served, and where to end that: once.
    expect(
      await push(
        claim,
        r.name,
        tags.map((u) => ({ ref: u.ref, old: A, new: ZERO_OID })),
        engine,
      ),
    ).toMatchObject({
      report: {
        links: [
          {
            text: expect.stringMatching(
              /^githost keeps the replaced commits until \w+ \d+, \d{4}, and anyone who can read this repository can still get them$/,
            ) as unknown,
            path: "/activity",
          },
          {
            text: "If they held a secret, change it first, then have an administrator remove them for good",
            path: "/docs/api/archived-refs#removing-one-for-good",
            root: true,
          },
        ],
      },
    });
    expect(await told()).toBe(1);
    // Past the first 20 refs (the default branch apart), events start no runs.
    const branches = Array.from(
      { length: 25 },
      (_, i) => `refs/heads/b${String(i)}`,
    );
    const f = pushFanout(["refs/heads/main", ...branches], "refs/heads/main");
    expect(f.quiet.size).toBe(0);
    expect([...f.runless]).toEqual(branches.slice(20));
    expect(f.lines).toEqual([
      "githost: 5 refs in this push got events but start no workflow runs: githost starts runs for at most 20 refs a push",
    ]);
    expect(
      pushFanout(
        ["refs/tags/a", "refs/tags/b", "refs/tags/c"],
        "refs/heads/main",
      ).quiet.size,
    ).toBe(0);
  });

  it("says nothing of kept commits when a branch deleted is still another branch's tip, or a merged pull request's head", async () => {
    const r = await repository("private");
    const { engine } = fakeEngine((h) => stored(h));
    const claim = await pushClaim(OWNER);
    const make = (name: string, at: string) => ({
      ref: "refs/heads/" + name,
      old: ZERO_OID,
      new: at,
    });
    const drop = async (name: string, at: string) =>
      (
        (await push(
          claim,
          r.name,
          [{ ref: "refs/heads/" + name, old: at, new: ZERO_OID }],
          engine,
        )) as { report: { links?: readonly { text: string }[] } }
      ).report.links?.length ?? 0;
    await push(
      claim,
      r.name,
      [make("main", A), make("same", A), make("merged", B), make("alone", C)],
      engine,
    );
    await sql(r.repoId, (s) => {
      s.exec(
        "INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, merged_oid, merged_at, act) VALUES (7, 'merged', ?, ?, 'main', ?, ?, 1, 0)",
        B,
        r.repoId,
        A,
        "d".repeat(40),
      );
    });
    expect(await drop("same", A)).toBe(0);
    expect(await drop("merged", B)).toBe(0);
    expect(await drop("alone", C)).toBe(2);
  });

  it("takes a push as a CI job's own seal while its job runs, by its permissions, and not once a re-run replaces it", async () => {
    const r = await repository("public");
    // The engine's answer for each branch: `plants` adds a workflow.
    const { engine, calls } = fakeEngine((h) =>
      stored(h, {
        paths_outside: h.commands.map(({ ref }) =>
          ref === "refs/heads/plants" || ref === "refs/tags/v1"
            ? { ref, outside: [".github/workflows/new.yml"], count: 1 }
            : { ref },
        ),
      }),
    );
    const actor: Repo.Actor = { accountId: OWNER_ID, ownerId: null };
    const { runId, write, read } = await sql(r.repoId, (s) => {
      const { workflowId } = CiRunsSql.registerWorkflow(
        s,
        r.repoId,
        { path: ".githost/workflows/ci.yml", name: "CI" },
        1,
      );
      const run = CiRunsSql.insertRun(
        s,
        r.repoId,
        {
          workflowId,
          title: null,
          event: "push",
          headOid: A,
          headBranch: "main",
          actor,
          triggeringActor: actor,
          status: "in_progress",
          pulls: [],
          act: ActsSql.put(s, actBy(actor)),
          noSecrets: null,
        },
        1,
      );
      const job = (key: string) =>
        CiSql.insertCheck(
          s,
          r.repoId,
          {
            kind: "job",
            headOid: A,
            headBranch: "main",
            name: key,
            creator: actor,
            status: "in_progress",
            conclusion: null,
            detailsUrl: null,
            externalId: null,
            startedAt: 1,
            completedAt: null,
            output: null,
            job: {
              runId: run.runId,
              suiteId: run.suiteId,
              attempt: 1,
              key,
              needs: [],
            },
          },
          1,
        ).checkId;
      return { runId: run.runId, write: job("build"), read: job("test") };
    });
    // A job's seal is repo's own; git forwards it unverified as what its service claim acts on.
    const asJob = async (
      job: number,
      perms: { contents: "read" | "write" },
    ): Promise<string> =>
      testSeal({
        iss: "git",
        key: TEST_KEYS.gitPrivate,
        sub: {
          kind: "service",
          purpose: "push",
          on: await testSeal({
            iss: "repo",
            key: TEST_KEYS.repoPrivate,
            sub: {
              kind: "job",
              repoId: r.repoId,
              run: runId,
              job,
              attempt: 1,
              perms,
            },
          }),
        },
      });
    const send = async (
      claim: string,
      ref: string,
      to = A,
    ): Promise<unknown> => {
      const { body } = frame(
        {
          repo: { owner: "acme", name: r.name },
          commands: [{ ref, old: ZERO_OID, new: to }],
          declared: 2048,
          options: {
            atomic: false,
            pushOptions: [],
            quiet: false,
            agent: "git/2.50",
          },
        },
        streamOf("PACK the pushed objects"),
      );
      const res = await handleRepoService(
        new Request("https://repo/git/receive", {
          method: "POST",
          headers: { authorization: "Bearer " + claim },
          body: await new Response(body).arrayBuffer(),
        }),
        env,
        { engine },
      );
      expect(res.status).toBe(200);
      return JSON.parse(
        new TextDecoder().decode(await res.arrayBuffer()).trim(),
      );
    };
    const writer = await asJob(write, { contents: "write" });
    expect(await send(writer, "refs/heads/from-job")).toEqual({
      report: {
        unpack: "ok",
        refs: [{ ref: "refs/heads/from-job", ok: true }],
      },
    });
    expect(
      await sql(r.repoId, (s) => RefsSql.select(s, "refs/heads/from-job")),
    ).toBeDefined();
    // Its update is github-actions[bot]'s in the ref log, as a job's commits over the API are: by
    // JOB_ID and that login, so /activity and the acceptance log name it (not a null actor).
    expect(
      await sql(r.repoId, (s) =>
        s
          .exec<{ agent_id: number; act: number }>(
            "SELECT agent_id, act FROM ref_log WHERE ref = ?",
            "refs/heads/from-job",
          )
          .toArray()
          .map((x) => {
            const act = ActsSql.select(s, x.act);
            return [x.agent_id, act.login, Acts.kindOf(act), act.job];
          }),
      ),
    ).toEqual([
      [JOB_ID, "github-actions[bot]", "agent", { runId, jobId: write }],
    ]);
    // As on GitHub, whatever its permissions, it can't create or change a workflow, nor policy.
    expect(calls[0]?.head.pathGrant).toEqual({
      s: [],
      n: [
        ".github/workflows/",
        ".githost/workflows/",
        ".githost/mods/",
        ".githost/register.ts",
        ".githost/config",
      ],
    });
    expect(await send(writer, "refs/heads/plants", B)).toEqual({
      report: {
        unpack: "ok",
        refs: [
          {
            ref: "refs/heads/plants",
            error:
              "a workflow's GITHUB_TOKEN can't create or change .github/workflows/ or .githost/workflows/ or .githost/mods/ or .githost/register.ts or .githost/config; this changes .github/workflows/new.yml",
            code: "path_limit",
          },
        ],
        // What a program reads: git shows no code of its own.
        messages: ["githost: refusal code: path_limit"],
      },
    });
    // A release job on an old branch tags the commit it runs on, whatever main's workflows are now: the
    // commit was accepted here, so nothing in it is the job's.
    expect(await send(writer, "refs/tags/v1")).toEqual({
      report: { unpack: "ok", refs: [{ ref: "refs/tags/v1", ok: true }] },
    });
    // A job has no ended work of its own: refs/heads/ended/* isn't its to write.
    expect(
      await send(writer, "refs/heads/ended/builder-7/20261213T2315Z"),
    ).toEqual({
      report: {
        unpack: "ok",
        refs: [
          {
            ref: "refs/heads/ended/builder-7/20261213T2315Z",
            error: "refs/heads/ended/* takes only an agent's own ended work",
            code: "ref_reserved",
          },
        ],
        messages: ["githost: refusal code: ref_reserved"],
      },
    });
    // A job that asked only to read may fetch but not push.
    expect(
      await send(await asJob(read, { contents: "read" }), "refs/heads/reader"),
    ).toEqual({
      refused: "forbidden",
      message:
        "this job's token lacks contents:write (add `contents: write` to its workflow's `permissions`)",
    });
    // A re-run is the run's next attempt: the first attempt's seal holds nothing here.
    await sql(r.repoId, (s) => {
      CiRunsSql.startAttempt(
        s,
        runId,
        2,
        { by: actor, act: ActsSql.put(s, actBy(actor)), noSecrets: null },
        2,
      );
    });
    // The repository is private, so the seal is told what anyone without a role is told.
    expect(await send(writer, "refs/heads/after-rerun")).toEqual({
      refused: "not-found",
      message: "repository not found",
    });
    expect(
      await sql(r.repoId, (s) => RefsSql.select(s, "refs/heads/after-rerun")),
    ).toBeUndefined();
  });

  it("refuses a push of more than MAX_REF_UPDATES updates whole, before checking or reserving", async () => {
    const r = await repository("private");
    const { engine, calls } = fakeEngine((h) => stored(h));
    const commands = Array.from({ length: MAX_REF_UPDATES + 1 }, (_, i) => ({
      ref: "refs/tags/v" + String(i),
      old: ZERO_OID,
      new: A,
    }));
    const answered = await push(
      await pushClaim(OWNER),
      r.name,
      commands,
      engine,
    );
    expect(answered).toMatchObject({
      report: { unpack: TOO_MANY_UPDATES },
    });
    expect(r.tenant.reserved).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("holds an annotated tag by its commit's checks (githost#1048)", async () => {
    const r = await repository("private");
    await sql(r.repoId, (s) =>
      Rules.put(
        s,
        "refs/tags/v*",
        {
          ...Protection.MIGRATED,
          reviews: null,
          blockCreations: false,
          checks: { strict: false, contexts: ["test"], runner: [] },
          checksOnCreate: true,
        },
        null,
        1,
      ),
    );
    // The tag is C, and what it tags is B.
    const { engine } = fakeEngine((h) =>
      stored(h, { tips: [{ oid: C, kind: "tag", peeled: B }] }),
    );
    const tag = async () =>
      push(
        await pushClaim(OTHER),
        r.name,
        [{ ref: "refs/tags/v1", old: ZERO_OID, new: C }],
        engine,
      );
    expect(await tag()).toMatchObject({
      report: {
        refs: [
          { error: 'protected: required status check "test" is expected' },
        ],
      },
    });
    await sql(r.repoId, (s) => {
      CiSql.insertStatus(
        s,
        r.repoId,
        {
          oid: B,
          context: "test",
          state: "success",
          description: null,
          targetUrl: null,
          creator: { accountId: 11, ownerId: null },
        },
        Date.now(),
      );
    });
    expect(await tag()).toMatchObject({
      report: { refs: [{ ref: "refs/tags/v1", ok: true }] },
    });
  });

  it("holds a branch's required checks on a direct push, as a merge is held, and lets a bypasser past saying so", async () => {
    const main = "refs/heads/main";
    const r = await repository("private", [[main, A]]);
    // No pull request required: only the check `test`, admins not held to it, on main and release/*.
    for (const pattern of ["main", "release/*"])
      await sql(r.repoId, (s) =>
        Rules.put(
          s,
          pattern,
          {
            ...Protection.MIGRATED,
            reviews: null,
            enforceAdmins: false,
            blockCreations: false,
            checks: { strict: false, contexts: ["test"], runner: [] },
          },
          null,
          1,
        ),
      );
    const status = (oid: string, state: "success" | "failure") =>
      sql(r.repoId, (s) => {
        CiSql.insertStatus(
          s,
          r.repoId,
          {
            oid,
            context: "test",
            state,
            description: null,
            targetUrl: null,
            creator: { accountId: 11, ownerId: null },
          },
          Date.now(),
        );
      });
    const { engine } = fakeEngine((h) => stored(h));
    const to = async (old: string, next: string) =>
      push(
        await pushClaim(OTHER),
        r.name,
        [{ ref: main, old, new: next }],
        engine,
      );
    const tip = () => sql(r.repoId, (s) => RefsSql.select(s, main)?.oid);
    // A writer: a commit nobody has checked is refused, and so is one whose check failed.
    expect(await to(A, B)).toMatchObject({
      report: {
        refs: [
          {
            ref: main,
            error: 'protected: required status check "test" is expected',
          },
        ],
      },
    });
    // A new branch under the rule isn't held, as on GitHub: block_creations is what holds one.
    expect(
      await push(
        await pushClaim(OTHER),
        r.name,
        [{ ref: "refs/heads/release/1.0", old: ZERO_OID, new: B }],
        engine,
      ),
    ).toMatchObject({
      report: { refs: [{ ref: "refs/heads/release/1.0", ok: true }] },
    });
    // Asked to, the rule's checks hold a new one too, until they've passed on its commit (githost#1048).
    await sql(r.repoId, (s) =>
      Rules.put(
        s,
        "hotfix/*",
        {
          ...Protection.MIGRATED,
          reviews: null,
          blockCreations: false,
          checks: { strict: false, contexts: ["test"], runner: [] },
          checksOnCreate: true,
        },
        null,
        1,
      ),
    );
    const hotfix = async () =>
      push(
        await pushClaim(OTHER),
        r.name,
        [{ ref: "refs/heads/hotfix/1", old: ZERO_OID, new: B }],
        engine,
      );
    expect(await hotfix()).toMatchObject({
      report: {
        refs: [
          {
            ref: "refs/heads/hotfix/1",
            error: 'protected: required status check "test" is expected',
          },
        ],
      },
    });
    await status(B, "failure");
    expect(await to(A, B)).toMatchObject({
      report: {
        refs: [
          {
            ref: main,
            error: 'protected: required status check "test" is failing',
          },
        ],
      },
    });
    expect(await tip()).toBe(A);
    // Once it passes on the commit, the push goes, and says nothing.
    await status(B, "success");
    const passed = await to(A, B);
    expect(passed).toMatchObject({
      report: { refs: [{ ref: main, ok: true }] },
    });
    expect(JSON.stringify(passed)).not.toContain("Bypassed");
    expect(await tip()).toBe(B);
    expect(await hotfix()).toMatchObject({
      report: { refs: [{ ref: "refs/heads/hotfix/1", ok: true }] },
    });
    // An administrator the rule doesn't hold goes past an unchecked commit, and is told what it skipped.
    r.tenant.role = "admin";
    expect(await to(B, C)).toMatchObject({
      report: {
        refs: [{ ref: main, ok: true }],
        messages: [
          "Bypassed rule violations for " + main + ":",
          "",
          '- Required status check "test" is expected.',
          "",
        ],
      },
    });
    expect(await tip()).toBe(C);
    // The ref's log and the audit log say it went past the rule's checks.
    expect(
      await sql(r.repoId, (q) =>
        q
          .exec<{ skipped: string }>(
            "SELECT json_extract(entry, '$.after.skipped') AS skipped FROM audit_log " +
              "WHERE json_extract(entry, '$.what') = 'bypass' ORDER BY seq",
          )
          .toArray()
          .map((e): unknown => JSON.parse(e.skipped)),
      ),
    ).toEqual([["required_status_checks"]]);
    // So does the push's own event, which the feed reads: "bypass" for the push past the rule, the
    // writer's checked push a plain one.
    expect(
      await sql(r.repoId, (q) =>
        q
          .exec<{ reason: string }>(
            "SELECT json_extract(payload, '$.reason') AS reason FROM repo_events " +
              "WHERE type = 'refs.pushed' AND subject_id = ? ORDER BY seq",
            main,
          )
          .toArray()
          .map((e) => e.reason),
      ),
    ).toEqual(["push", "bypass"]);
  });

  it("reads the branch rules once for a push, however many refs it updates", async () => {
    // The same push of 40 tags into a repository with 30 rules and one with none: what the rules cost
    // is the difference, and it doesn't grow with the refs.
    const tags = Array.from({ length: 40 }, (_, i) => ({
      ref: "refs/tags/v" + String(i),
      old: ZERO_OID,
      new: A,
    }));
    const readOf = async (rules: number): Promise<number> => {
      const r = await repository("private");
      await sql(r.repoId, (s) => {
        for (let i = 0; i < rules; i++)
          Rules.put(
            s,
            "release/" + String(i) + "/*",
            { ...Protection.MIGRATED, reviews: null },
            null,
            1,
          );
      });
      const { engine } = fakeEngine((h) => stored(h));
      const claim = await pushClaim(OWNER);
      return (
        await rowsOf(domain(r.repoId), async () => {
          expect(await push(claim, r.name, tags, engine)).toMatchObject({
            report: { unpack: "ok" },
          });
        })
      ).read;
    };
    const none = await readOf(0);
    const thirty = await readOf(30);
    // The start's read and the commit's: a few times 30, never 30 for each of the 40 tags.
    expect(thirty - none).toBeLessThan(4 * 30);
  });

  it("creates a branch: the engine is granted the push, the ref and the pack are recorded, and the usage settles", async () => {
    const r = await repository("private");
    const { engine, calls } = fakeEngine((h) => stored(h));
    expect(
      await push(
        await pushClaim(OWNER),
        r.name,
        [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
        engine,
      ),
    ).toEqual({
      report: { unpack: "ok", refs: [{ ref: "refs/heads/main", ok: true }] },
    });
    const [call] = calls;
    if (call === undefined) throw new Error("no engine call");
    expect(call.pack).toBe("PACK the pushed objects");
    const prefix = "r" + String(r.repoId);
    expect(call.head).toMatchObject({
      commands: [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
      objects: 0,
      bytes: 0,
      head: null,
      hooks: null,
      pathGrant: null,
      scope: { read: [prefix], keys: [], forget: [] },
    });
    expect(call.head.key.startsWith(prefix + "/")).toBe(true);
    const keys = await importIssuerKeys(
      TEST_KEYS.principalPublic,
      TEST_KEYS.servicePublic,
    );
    const grant = await openClaims(call.head.grant, {
      keys,
      self: "engine",
      now: Date.now(),
    });
    expect(grant.claims).toEqual({
      kind: "packs",
      purpose: "push",
      for: OWNER_ID,
      repo: prefix,
      write: prefix,
      digest: await packsDigest(call.head.scope),
    });
    const after = await sql(r.repoId, (s) => ({
      main: RefsSql.select(s, "refs/heads/main")?.oid,
      packs: PacksSql.select(s).map((p) => [p.key, p.objects, p.cut]),
      receives: s.exec("SELECT id FROM receives").toArray().length,
      log: s
        .exec<{
          ref: string;
          agent_id: number;
          reason: string;
          login: string | null;
        }>(
          "SELECT l.ref, l.agent_id, l.reason, a.login FROM ref_log l JOIN acts a ON a.id = l.act",
        )
        .toArray(),
      events: s
        .exec<{ type: string }>("SELECT type FROM repo_events")
        .toArray()
        .map((e) => e.type),
      pushedAt: s
        .exec<{ pushedAt: number | null }>(
          "SELECT pushed_at AS pushedAt FROM repo",
        )
        .one().pushedAt,
    }));
    // What the payer's Tenant is sent for the push: the facts with pushedAt and that the default
    // branch has no finished checks (from the ref write), then the feed row, then what an organization's
    // webhooks would hear. That one always goes: only the Tenant knows whether there are any (githost#604).
    const replicated = (await pending(r.repoId))
      .filter((p) => p.dest.startsWith("tenant:"))
      .slice(-4)
      .map((p): unknown => JSON.parse(p.event));
    expect(after).toEqual({
      main: A,
      packs: [[call.head.key, 3, { bottom: [], heads: [A] }]],
      receives: 0,
      log: [
        {
          ref: "refs/heads/main",
          agent_id: OWNER_ID,
          reason: "push",
          login: "acme",
        },
      ],
      events: after.events,
      pushedAt: after.pushedAt,
    });
    expect(after.events).toContain("refs.pushed");
    expect(after.pushedAt).toBeGreaterThan(0);
    // The facts go on the push's own event's row, so after the checks, which the move noted before it;
    // each sets columns of its own on the repository's row.
    expect(replicated).toMatchObject([
      { type: "repo/checks", checks: { state: "none" } },
      {
        type: "repo/facts",
        repoId: r.repoId,
        pushedAt: after.pushedAt,
        // The row's push and counts, from the rows the triggers keep.
        lastPush: { accountId: OWNER_ID, ref: "refs/heads/main" },
        refs: 1,
        openPulls: 0,
      },
      { type: "feed/event", kind: "refs.pushed", actorId: OWNER_ID },
      {
        type: "repo/hooks",
        repoId: r.repoId,
        events: [
          { event: "push", action: null },
          { event: "create", action: null },
        ],
      },
    ]);
    await drain(r.repoId);
    expect(r.tenant.settles.map((x) => [x.reservationId, x.bytes])).toEqual([
      ["res-" + String(r.repoId), 512],
    ]);
  });

  it("counts what a push stores in its facts when no room was held, and settles it when some was", async () => {
    const r = await repository("private");
    const claim = await pushClaim(OWNER);
    const main = [{ ref: "refs/heads/main", old: ZERO_OID, new: A }];
    const { engine } = fakeEngine((h) =>
      stored(h, {
        commits: h.commands.map((c) => c.new),
        tips: h.commands.map((c) => ({
          oid: c.new,
          kind: "commit",
          peeled: null,
          subject: "Add it",
        })),
      }),
    );
    const heard = async (): Promise<unknown[]> =>
      (await pending(r.repoId))
        .filter((p) => p.dest.startsWith("tenant:"))
        .map((p): unknown => JSON.parse(p.event))
        .filter((e) => Reflect.get(Object(e), "type") === "repo/facts")
        .map((e): unknown =>
          Reflect.get(Object(Reflect.get(Object(e), "stored")), "bytes"),
        );
    r.tenant.roomy = true;
    await push(claim, r.name, main, engine);
    expect((await heard()).at(-1)).toBe(512);
    // The same push again moves nothing, so what it stored is garbage and isn't counted.
    await push(claim, r.name, main, engine);
    expect(await sql(r.repoId, (s) => RepoSql.selectStored(s).bytes)).toBe(512);
    // One that only opens a pull request moves no ref of its own, and is counted all the same.
    await push(
      claim,
      r.name,
      [{ ref: "refs/for/main", old: ZERO_OID, new: B }],
      engine,
    );
    expect((await heard()).at(-1)).toBe(1024);
    await drain(r.repoId);
    expect(r.tenant.settles).toEqual([]);
    // Near the limit room is held: that push's settle releases it, and tells the total too.
    r.tenant.roomy = false;
    const topic = [{ ref: "refs/heads/topic", old: ZERO_OID, new: A }];
    await push(claim, r.name, topic, engine);
    await push(claim, r.name, topic, engine);
    expect(await sql(r.repoId, (s) => RepoSql.selectStored(s).bytes)).toBe(
      1536,
    );
    await drain(r.repoId);
    expect(r.tenant.settles.map((x) => x.bytes)).toEqual([1536, 1536]);
  });

  it("settles what a push to a wiki stores, which no facts bring its payer", async () => {
    const r = await repository("private", [], 949);
    r.tenant.roomy = true;
    const { engine } = fakeEngine((h) => stored(h));
    expect(
      await push(
        await pushClaim(OWNER),
        r.name,
        [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
        engine,
      ),
    ).toMatchObject({ report: { refs: [{ ok: true }] } });
    expect(await pending(r.repoId)).toEqual([]);
    await drain(r.repoId);
    expect(r.tenant.settles.map((x) => x.bytes)).toEqual([512]);
  });

  it("records a push's `-o session=` in the ref log and on refs.pushed, and refuses an invalid one whole", async () => {
    const r = await repository("private");
    const { engine, calls } = fakeEngine((h) => stored(h));
    expect(
      await push(
        await pushClaim(OWNER),
        r.name,
        [
          { ref: "refs/heads/main", old: ZERO_OID, new: A },
          { ref: "refs/heads/topic", old: ZERO_OID, new: B },
        ],
        engine,
        false,
        ["session=https://user@agents.example/s"],
      ),
    ).toEqual({
      report: {
        unpack: "ok",
        refs: [
          {
            ref: "refs/heads/main",
            error:
              "session: session URL carries credentials (user or password); remove them",
          },
          {
            ref: "refs/heads/topic",
            error:
              "session: session URL carries credentials (user or password); remove them",
          },
        ],
      },
    });
    expect(calls).toHaveLength(0);
    // The last `session=` wins, as git's own last-option-wins reading of `-o` would suggest.
    expect(
      await push(
        await pushClaim(OWNER),
        r.name,
        [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
        engine,
        false,
        [
          "session=not a url",
          "session=https://claude.ai/code/session_01AbCdEf",
        ],
      ),
    ).toEqual({
      report: { unpack: "ok", refs: [{ ref: "refs/heads/main", ok: true }] },
    });
    const recorded = await sql(r.repoId, (s) => ({
      log: s
        .exec<{ session: string | null }>("SELECT session FROM ref_log")
        .toArray()
        .map((l) => l.session),
      pushed: s
        .exec<{ payload: string }>(
          "SELECT payload FROM repo_events WHERE type = 'refs.pushed'",
        )
        .toArray()
        .map((e): unknown => JSON.parse(e.payload)),
    }));
    expect(recorded.log).toEqual(["https://claude.ai/code/session_01AbCdEf"]);
    expect(recorded.pushed).toMatchObject([
      { session: "https://claude.ai/code/session_01AbCdEf" },
    ]);
  });

  it("attributes the pack's commits to the push that moved a ref, first pusher kept, a session written once", async () => {
    const r = await repository("private");
    const X = "e".repeat(40);
    const S1 = "https://claude.ai/code/session_01First";
    const S2 = "https://claude.ai/code/session_01Second";
    const first = fakeEngine((h) => stored(h, { commits: [A, X] }));
    await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
      first.engine,
      false,
      ["session=" + S1],
    );
    // X again in the next pack (a pack can carry commits githost has): it keeps its first session.
    const second = fakeEngine((h) => stored(h, { commits: [B, X] }));
    await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: "refs/heads/main", old: A, new: B }],
      second.engine,
      false,
      ["session=" + S2],
    );
    // A push that moves nothing (stale) attributes nothing.
    const stale = fakeEngine((h) => stored(h, { commits: [C] }));
    await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: "refs/heads/main", old: A, new: C }],
      stale.engine,
    );
    const rows = await sql(r.repoId, (s) =>
      s
        .exec<{
          oid: string;
          agent_id: number | null;
          login: string | null;
          session: string | null;
          session_via: string | null;
          seq: number;
          ref: string | null;
        }>(
          "SELECT c.oid, c.agent_id, a.login, c.session, c.session_via, c.seq, c.ref FROM commit_pushes c JOIN acts a ON a.id = c.act ORDER BY c.oid",
        )
        .toArray()
        .map((x) => ({ ...x })),
    );
    expect(rows).toEqual([
      {
        oid: A,
        agent_id: OWNER_ID,
        login: "acme",
        session: S1,
        session_via: "push",
        seq: 1,
        ref: "refs/heads/main",
      },
      {
        oid: B,
        agent_id: OWNER_ID,
        login: "acme",
        session: S2,
        session_via: "push",
        seq: 2,
        ref: "refs/heads/main",
      },
      {
        oid: X,
        agent_id: OWNER_ID,
        login: "acme",
        session: S1,
        session_via: "push",
        seq: 1,
        ref: "refs/heads/main",
      },
    ]);
  });

  it("names the ref that carried each commit: all of a one-ref push's, and each update's own tip of one that moves several", async () => {
    const r = await repository("private");
    const X = "e".repeat(40);
    const { engine } = fakeEngine((h) => stored(h, { commits: [A, B, X] }));
    await push(
      await pushClaim(OWNER),
      r.name,
      [
        { ref: "refs/heads/topic", old: ZERO_OID, new: A },
        { ref: "refs/heads/main", old: ZERO_OID, new: A },
        { ref: "refs/heads/later", old: ZERO_OID, new: B },
      ],
      engine,
    );
    const refs = await sql(r.repoId, (s) =>
      s
        .exec<{ oid: string; ref: string | null }>(
          "SELECT oid, ref FROM commit_pushes ORDER BY oid",
        )
        .toArray()
        .map((x) => ({ ...x })),
    );
    // A: both main and topic point at it, and the default branch comes first. X: an update's
    // history, not its tip, which only the engine's walk can name, so none rather than a guess.
    expect(refs).toEqual([
      { oid: A, ref: "refs/heads/main" },
      { oid: B, ref: "refs/heads/later" },
      { oid: X, ref: null },
    ]);
  });

  it("takes the engine's walk for the rest of a push of several refs (carried_by)", async () => {
    const r = await repository("private");
    const X = "e".repeat(40);
    const Y = "f".repeat(40);
    // The engine reached X from topic (command 0) and nothing reached Y.
    const { engine } = fakeEngine((h) =>
      stored(h, { commits: [A, B, X, Y], carried_by: [1, 2, 0, -1] }),
    );
    await push(
      await pushClaim(OWNER),
      r.name,
      [
        { ref: "refs/heads/topic", old: ZERO_OID, new: A },
        { ref: "refs/heads/main", old: ZERO_OID, new: A },
        { ref: "refs/heads/later", old: ZERO_OID, new: B },
      ],
      engine,
    );
    const refs = await sql(r.repoId, (s) =>
      s
        .exec<{ oid: string; ref: string | null }>(
          "SELECT oid, ref FROM commit_pushes ORDER BY oid",
        )
        .toArray()
        .map((x) => ({ ...x })),
    );
    expect(refs).toEqual([
      { oid: A, ref: "refs/heads/main" },
      { oid: B, ref: "refs/heads/later" },
      { oid: X, ref: "refs/heads/topic" },
      { oid: Y, ref: null },
    ]);
  });

  it("queues nothing for what isn't there: no workflow file, no open pull, no other branch", async () => {
    const X = "e".repeat(40);
    const Y = "f".repeat(40);
    const r = await repository("private", [["refs/heads/main", A]]);
    const to = async (
      old: string,
      oid: string,
      workflows: boolean,
      paths: string[],
    ) => {
      const { engine } = fakeEngine((h) =>
        stored(h, {
          commits: [oid],
          tips: [{ oid, kind: "commit", peeled: null, workflows }],
          paths: [{ ref: "refs/heads/main", paths, truncated: false }],
        }),
      );
      await sql(r.repoId, (s) => {
        s.exec("DELETE FROM actor_queue");
        s.exec("DELETE FROM ci_dispatch_armed");
      });
      await push(
        await pushClaim(OWNER),
        r.name,
        [{ ref: "refs/heads/main", old, new: oid }],
        engine,
      );
      return sql(r.repoId, (s) => ({
        queued: waitingIn(s)
          .map((m) => m.type)
          .filter((type) =>
            [
              "ci/dispatch",
              "ci/learn",
              "merge/base",
              "overlaps/sweep",
              "overlaps/moved",
              "overlaps/touched",
            ].includes(type),
          )
          .sort(),
        dispatches: s
          .exec<{ n: number }>("SELECT count(*) AS n FROM ci_dispatches")
          .one().n,
        learned: s
          .exec<{ learned: string | null }>(
            "SELECT learned FROM ci_default_state",
          )
          .one().learned,
        // The facts are on the push's own row.
        puts: s
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM repo_events WHERE type = 'stream.put' AND sends LIKE '%\"facts\"%'",
          )
          .one().n,
        facts: s
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM repo_events WHERE type = 'refs.pushed' AND sends LIKE '%\"facts\"%'",
          )
          .one().n,
      }));
    };
    const none = await to(A, B, false, ["src/a.ts"]);
    expect(none).toMatchObject({ queued: [], dispatches: 0, learned: B });
    expect(none.facts).toBe(1);
    // The push that adds the first workflow runs it, and is read.
    const added = await to(B, X, true, [".github/workflows/ci.yml"]);
    expect(added).toMatchObject({
      queued: ["ci/dispatch", "ci/learn"],
      dispatches: 1,
      learned: B,
      puts: none.puts,
    });
    // Read at X: a push that leaves the files alone runs them, and reads nothing.
    await sql(r.repoId, (s) =>
      s.exec(
        "UPDATE ci_default_state SET learned = ?, read_to = (SELECT max(seq) FROM ref_log)",
        X,
      ),
    );
    const kept = await to(X, Y, true, ["src/a.ts"]);
    expect(kept).toMatchObject({
      queued: ["ci/dispatch"],
      dispatches: 2,
      learned: Y,
    });
  });

  it("attributes a refs/for push's commits to its pusher, carried by the pull request's head", async () => {
    const r = await repository("private", [["refs/heads/main", A]]);
    const { engine } = fakeEngine((h) =>
      stored(h, {
        commits: [B],
        tips: h.commands.map((c) => ({
          oid: c.new,
          kind: "commit",
          peeled: null,
          subject: "Add b",
        })),
      }),
    );
    await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: "refs/for/main", old: ZERO_OID, new: B }],
      engine,
    );
    const rows = await sql(r.repoId, (s) =>
      s
        .exec<{ oid: string; ref: string | null; agent_id: number | null }>(
          "SELECT oid, ref, agent_id FROM commit_pushes ORDER BY oid",
        )
        .toArray()
        .map((x) => ({ ...x })),
    );
    // A merge that lands B later (a fast-forward) finds it already the proposer's.
    expect(rows).toEqual([
      { oid: B, ref: "refs/pull/1/head", agent_id: OWNER_ID },
    ]);
  });

  // POST /provenance/sessions, measured with one commit and the most one attach names (#220).
  for (const n of [1, 100])
    it(`attaches a session to ${String(n)} commits within the route's rows`, async () => {
      const r = await repository("private");
      const commits = Array.from({ length: n }, (_, i) =>
        (0xa00000 + i).toString(16).padStart(40, "0"),
      );
      const tip = commits.at(-1) ?? A;
      const { engine } = fakeEngine((h) => stored(h, { commits }));
      await push(
        await pushClaim(OWNER),
        r.name,
        [{ ref: "refs/heads/main", old: ZERO_OID, new: tip }],
        engine,
      );
      const used = await ownRowsOf(domain(r.repoId), async () => {
        const res = await domain(r.repoId).fetch(
          "https://repo/provenance/sessions",
          {
            method: "POST",
            headers: {
              authorization:
                "Bearer " +
                (await testSeal({
                  iss: "auth",
                  key: TEST_KEYS.authPrivate,
                  sub: OWNER,
                })),
              "content-type": "application/json",
            },
            body: JSON.stringify({
              commits,
              session: "https://claude.ai/code/session_01Rows",
            }),
          },
        );
        expect(await res.json()).toMatchObject({ ok: true });
      });
      // provenance-routes.ts: 40 / 8, and 5 / 2 a commit.
      expect(used.read).toBeLessThanOrEqual(40 + 5 * n);
      expect(used.written).toBeLessThanOrEqual(8 + 2 * n);
    });

  it("attaches a session by API to the pusher's commits once, refusing others' and unknown ones by name", async () => {
    const r = await repository("private");
    const S = "https://claude.ai/code/session_01Later";
    const { engine } = fakeEngine((h) => stored(h, { commits: [A] }));
    await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
      engine,
    );
    const attach = async (
      who: Principal,
      commits: readonly string[],
    ): Promise<unknown> => {
      const res = await domain(r.repoId).fetch(
        "https://repo/provenance/sessions",
        {
          method: "POST",
          headers: {
            authorization:
              "Bearer " +
              (await testSeal({
                iss: "auth",
                key: TEST_KEYS.authPrivate,
                sub: who,
              })),
            "content-type": "application/json",
          },
          body: JSON.stringify({ commits, session: S }),
        },
      );
      expect(res.status).toBe(200);
      return res.json();
    };
    expect(await attach(OWNER, [A, B])).toMatchObject({
      ok: false,
      status: 422,
      commits: [B],
    });
    expect(await attach(OTHER, [A])).toMatchObject({
      ok: false,
      status: 403,
      commits: [A],
    });
    expect(await attach(OWNER, [A.toUpperCase()])).toEqual({
      ok: true,
      session: S,
      via: "api",
      commits: [A],
    });
    expect(await attach(OWNER, [A])).toMatchObject({
      ok: false,
      status: 422,
      commits: [A],
    });
    expect(
      await sql(r.repoId, (s) =>
        s
          .exec<{ session: string | null; session_via: string | null }>(
            "SELECT session, session_via FROM commit_pushes WHERE oid = ?",
            A,
          )
          .one(),
      ),
    ).toMatchObject({ session: S, session_via: "api" });
    // One event, for the attach that took: who attached which session to which commits.
    expect(
      await sql(r.repoId, (s) =>
        s
          .exec<{
            type: string;
            actor_id: number | null;
            subject_kind: string;
            payload: string;
          }>(
            "SELECT type, actor_id, subject_kind, payload FROM repo_events WHERE type = 'provenance.session_attached'",
          )
          .toArray()
          .map((e) => ({ ...e, payload: JSON.parse(e.payload) as unknown })),
      ),
    ).toEqual([
      {
        type: "provenance.session_attached",
        actor_id: OWNER_ID,
        subject_kind: "commit",
        payload: { session: S, commits: [A] },
      },
    ]);
  });

  it("records no session for a person's push without one", async () => {
    const r = await repository("private");
    const { engine } = fakeEngine((h) => stored(h));
    await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
      engine,
    );
    expect(
      await sql(r.repoId, (s) => ({
        log: s
          .exec<{ session: string | null }>("SELECT session FROM ref_log")
          .one().session,
        pushed: JSON.parse(
          s
            .exec<{ payload: string }>(
              "SELECT payload FROM repo_events WHERE type = 'refs.pushed'",
            )
            .one().payload,
        ) as unknown,
      })),
    ).toMatchObject({ log: null, pushed: { session: null } });
  });

  it("makes the first push's branch the default: main, then master, then the first named; and only the first push's", async () => {
    const pushed = async (
      names: readonly string[],
      then: readonly string[] = [],
    ) => {
      const r = await repository("private");
      const { engine } = fakeEngine((h) => stored(h));
      const claim = await pushClaim(OWNER);
      for (const refs of [names, then])
        if (refs.length > 0)
          await push(
            claim,
            r.name,
            refs.map((ref) => ({ ref, old: ZERO_OID, new: A })),
            engine,
          );
      return sql(r.repoId, (s) => ({
        is: RepoSql.select(s)?.defaultBranch,
        edits: s
          .exec("SELECT 1 FROM repo_events WHERE type = 'repo.edited'")
          .toArray().length,
      }));
    };
    const heads = (...names: string[]) => names.map((n) => "refs/heads/" + n);
    expect(await pushed(heads("master"))).toEqual({ is: "master", edits: 1 });
    expect(await pushed(heads("dev", "master", "main"))).toEqual({
      is: "main",
      edits: 0,
    });
    expect((await pushed(heads("dev", "master"))).is).toBe("master");
    expect((await pushed(heads("trunk", "dev"))).is).toBe("trunk");
    // Tags alone choose nothing, so the branch pushed next still does.
    expect(await pushed(["refs/tags/v1"], heads("trunk"))).toEqual({
      is: "trunk",
      edits: 1,
    });
    // A later push never changes it.
    expect(await pushed(heads("trunk"), heads("main"))).toEqual({
      is: "trunk",
      edits: 1,
    });
  });

  it("leaves an empty repository's default alone for a first push that may not choose it", async () => {
    const after = async (
      who: Principal,
      names: readonly string[],
      first: (r: Awaited<ReturnType<typeof repository>>) => unknown = () =>
        undefined,
    ) => {
      const r = await repository("private");
      await first(r);
      const { engine } = fakeEngine((h) => stored(h));
      await push(
        await pushClaim(who),
        r.name,
        names.map((ref) => ({ ref, old: ZERO_OID, new: A })),
        engine,
      );
      return sql(r.repoId, (s) => ({
        is: RepoSql.select(s)?.defaultBranch,
        work: RefsSql.select(s, WORK)?.oid,
      }));
    };
    const WORK = "refs/heads/work";
    const kept = { is: "main", work: A };
    // Not an administrator; one held to some branches, or to some folders.
    expect(await after(OTHER, [WORK])).toEqual(kept);
    expect(
      await after(OTHER, [WORK], (r) => {
        r.tenant.role = "admin";
        r.tenant.refs = ["refs/heads/work"];
      }),
    ).toEqual(kept);
    expect(
      await after(OTHER, [WORK], (r) => {
        r.tenant.role = "admin";
        r.tenant.paths = ["docs/"];
      }),
    ).toMatchObject({ is: "main" });
    expect(
      await after(OTHER, [WORK], (r) => {
        r.tenant.role = "admin";
      }),
    ).toEqual({ is: "work", work: A });
    // A ref of the push was refused: it might have been the one to choose.
    expect(await after(OWNER, [WORK, "refs/archive/1"])).toEqual(kept);
    // A rule names the branch that matters.
    expect(
      await after(OWNER, [WORK], (r) =>
        sql(r.repoId, (s) => {
          Rules.put(
            s,
            "main",
            { ...Protection.MIGRATED, reviews: null },
            null,
            1,
          );
        }),
      ),
    ).toEqual(kept);
    // An agent's saved work is never a default branch.
    expect(
      (await after(OWNER, ["refs/heads/ended/bot/2026-12-15T00-00-00Z"])).is,
    ).toBe("main");
  });

  it("applies each ref of a push that isn't atomic, and reports a stale one alone", async () => {
    const r = await repository("private", [["refs/heads/main", A]]);
    const { engine } = fakeEngine((h) => stored(h));
    expect(
      await push(
        await pushClaim(OWNER),
        r.name,
        [
          { ref: "refs/heads/main", old: B, new: C },
          { ref: "refs/heads/topic", old: ZERO_OID, new: B },
        ],
        engine,
      ),
    ).toEqual({
      report: {
        unpack: "ok",
        refs: [
          { ref: "refs/heads/main", error: "stale info" },
          { ref: "refs/heads/topic", ok: true },
        ],
      },
    });
  });

  it("tells the pusher how many Agent-Session trailers linked nothing, and says nothing when all did", async () => {
    const r = await repository("private");
    const said = async (
      ignored: number | undefined,
      old: string,
      oid: string,
    ) => {
      const { engine } = fakeEngine((h) =>
        stored(h, { commits: [oid], sessions_ignored: ignored }),
      );
      const got = await push(
        await pushClaim(OWNER),
        r.name,
        [{ ref: "refs/heads/topic", old, new: oid }],
        engine,
      );
      return JSON.stringify(got);
    };
    expect(await said(2, ZERO_OID, A)).toContain(
      "provenance: sessions_ignored=2 (Agent-Session trailers that aren't valid session URLs)",
    );
    expect(await said(undefined, A, B)).not.toContain("sessions_ignored");
  });

  it("tells the pusher of folders that list one name twice, and says nothing without any", async () => {
    const r = await repository("private");
    const said = async (folders: number, old: string, oid: string) => {
      const twice = { folders, folder: "f".repeat(40), name: '"a.yml"' };
      const { engine } = fakeEngine((h) =>
        stored(h, { commits: [oid], ...(folders === 0 ? {} : { twice }) }),
      );
      const got = await push(
        await pushClaim(OWNER),
        r.name,
        [{ ref: "refs/heads/topic", old, new: oid }],
        engine,
      );
      return JSON.stringify(got).replaceAll('\\"', '"');
    };
    expect(await said(1, ZERO_OID, A)).toContain(
      'warning: folder ffffffffff lists "a.yml" twice. git show gives one of the two and a clone the other.',
    );
    expect(await said(3, A, B)).toContain(
      'warning: 3 folders list a name twice (folder ffffffffff lists "a.yml" twice).',
    );
    expect(await said(0, B, D)).not.toContain("twice");
  });

  it("tells the pusher how many files are kept in Git LFS, once a ref moved, and says nothing without any", async () => {
    const r = await repository("private");
    const said = async (
      lfs:
        | { files: number; bytes: number; named: [string, number][] }
        | undefined,
      old: string,
      oid: string,
    ) => {
      const { engine } = fakeEngine((h) => stored(h, { commits: [oid], lfs }));
      const got = await push(
        await pushClaim(OWNER),
        r.name,
        [{ ref: "refs/heads/topic", old, new: oid }],
        engine,
      );
      return JSON.stringify(got);
    };
    const [one, other] = ["1".repeat(64), "2".repeat(64)];
    const missing = () => sql(r.repoId, (s) => LfsSql.countMissing(s));
    const many = {
      files: 12,
      bytes: 48_000_000,
      named: [
        [one, 40_000_000],
        [other, 8_000_000],
      ] as [string, number][],
    };
    const first = await said(many, ZERO_OID, A);
    expect(first).toContain(
      "12 files are kept in Git LFS, and their contents didn't come (48 MB).",
    );
    // A clone made to bring a repository here has only pointers, until it fetches the files.
    expect(first).toMatch(
      new RegExp(
        `run git lfs fetch --all, then git lfs push --all https?://[^/]+/acme/${r.name}\\.git"`,
      ),
    );
    expect(await missing()).toEqual({
      files: 2,
      bytes: 48_000_000,
      more: false,
    });
    // One that has arrived since is named again by a later push, and isn't missing for it.
    await sql(r.repoId, (s) => {
      const file = { oid: one, bytes: 40_000_000 };
      const key = "lfs/r" + String(r.repoId) + "/k/0";
      LfsSql.expect(s, file, key, { accountId: 1, ownerId: null }, 1);
      LfsSql.markHere(s, { ...file, key }, 1);
    });
    expect(await said(many, A, B)).toContain(
      "11 files are kept in Git LFS, and their contents didn't come (8 MB).",
    );
    const sent = { files: 1, bytes: 40_000_000 };
    expect(
      await said({ ...sent, named: [[one, 40_000_000]] }, B, D),
    ).not.toContain("LFS");
    expect(await missing()).toEqual({
      files: 1,
      bytes: 8_000_000,
      more: false,
    });
    // Refused: nothing came at all, so there's nothing to say of its files.
    const never: [string, number][] = [["3".repeat(64), 1]];
    expect(await said({ ...many, named: never }, A, C)).not.toContain("LFS");
    expect((await missing()).files).toBe(1);
    expect(await said(undefined, D, C)).not.toContain("LFS");
  });

  it("marks a pack that holds a refused ref's commits, so no fetch streams it, until a ref reaches them", async () => {
    const r = await repository("private", [["refs/heads/main", A]]);
    const { engine } = fakeEngine((h) => stored(h));
    const claim = await pushClaim(OWNER);
    const strays = () =>
      sql(r.repoId, (s) => PacksSql.select(s).map((p) => p.stray));
    const stale = { ref: "refs/heads/main", old: B, new: C };
    await push(
      claim,
      r.name,
      [stale, { ref: "refs/heads/topic", old: ZERO_OID, new: B }],
      engine,
    );
    expect(await strays()).toEqual([[C]]);
    expect(
      await sql(r.repoId, (s) => PacksSql.selectWork(s, "reclaim")),
      "a scan is due",
    ).toBeDefined();
    // The same commit by another ref: nothing in the pack is out of reach.
    const { engine: none } = fakeEngine((h) => stored(h, { stored: false }));
    await push(
      claim,
      r.name,
      [{ ref: "refs/heads/again", old: ZERO_OID, new: C }],
      none,
    );
    expect(await strays()).toEqual([undefined]);
    // Refused before the engine had the push (a ref nobody may write): its tip has no name here.
    await push(
      claim,
      r.name,
      [
        { ref: "refs/archive/x", old: ZERO_OID, new: C },
        { ref: "refs/heads/other", old: ZERO_OID, new: B },
      ],
      engine,
    );
    expect(await strays()).toEqual([undefined, [PacksSql.UNKNOWN_TIP]]);
  });

  it("tells the pusher of other work already changing the paths it changed, in the report's messages", async () => {
    const r = await repository("private", [
      ["refs/heads/main", A],
      ["refs/heads/maps", C],
    ]);
    await sql(r.repoId, (s) => {
      OverlapsSql.forget(s);
      s.exec(
        "INSERT INTO overlap_branches (ref, base_ref, head_oid, paths, agent_id, pushed_at) VALUES ('refs/heads/maps', 'main', '', 'src/map.ts', ?, ?)",
        OTHER_ID,
        Date.now() - 300_000, // pushed within the week: open work
      );
      // Who pushed it, as their push kept their login: the line names them.
      s.exec(
        "INSERT INTO ref_log (ref, old, new, agent_id, agent_owner_id, at, act) VALUES ('refs/heads/maps', ?, ?, ?, NULL, ?, ?)",
        ZERO_OID,
        C,
        OTHER_ID,
        Date.now() - 300_000,
        ActsSql.put(s, actOf(OTHER_ID, null, { login: "octo/mapper" })),
      );
    });
    const { engine } = fakeEngine((h) =>
      stored(h, {
        paths: [
          {
            ref: "refs/heads/geo",
            paths: ["src/map.ts", "src/geo.ts"],
            truncated: false,
          },
        ],
      }),
    );
    const answer = await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: "refs/heads/geo", old: ZERO_OID, new: B }],
      engine,
    );
    expect(answer).toEqual({
      report: {
        unpack: "ok",
        refs: [{ ref: "refs/heads/geo", ok: true }],
        messages: [
          "also changing these files: maps, by octo/mapper, pushed 5 min ago: src/map.ts",
        ],
        link: {
          text: "also changing these files: see maps compared with main",
          path: "/compare?base=main&head=maps",
        },
      },
    });
  });

  it("pages branches' and tags' updates alone with work, in the same order, and every ref's without it", async () => {
    const r = await repository("private", [["refs/heads/main", A]]);
    const refs = await sql(r.repoId, (s) => {
      for (const ref of [
        "refs/heads/maps",
        "refs/landing/queue/main",
        "refs/tags/v1",
        "refs/locks/main",
        "refs/heads-like",
        "refs/heads/geo",
      ])
        s.exec(
          "INSERT INTO ref_log (ref, old, new, agent_id, agent_owner_id, at, act) VALUES (?, ?, ?, ?, NULL, ?, ?)",
          ref,
          ZERO_OID,
          C,
          OTHER_ID,
          Date.now(),
          ActsSql.put(s, actOf(OTHER_ID, null, { login: "octo/mapper" })),
        );
      const page = (work: boolean | undefined) =>
        RefsSql.selectLog(s, { before: null, limit: 6, work }).map(
          (u) => u.ref,
        );
      return { work: page(true), all: page(undefined) };
    });
    expect(refs.work.slice(0, 3)).toEqual([
      "refs/heads/geo",
      "refs/tags/v1",
      "refs/heads/maps",
    ]);
    expect(refs.work.every((ref) => /^refs\/(heads|tags)\//.test(ref))).toBe(
      true,
    );
    expect(refs.all).toEqual([
      "refs/heads/geo",
      "refs/heads-like",
      "refs/locks/main",
      "refs/tags/v1",
      "refs/landing/queue/main",
      "refs/heads/maps",
    ]);
  });

  it("tells a push to refs/for/<branch> of other work on its paths, as a branch's push is told", async () => {
    const r = await repository("private", [
      ["refs/heads/main", A],
      ["refs/heads/maps", C],
    ]);
    await sql(r.repoId, (s) => {
      OverlapsSql.forget(s);
      s.exec(
        "INSERT INTO overlap_branches (ref, base_ref, head_oid, paths, agent_id, pushed_at) VALUES ('refs/heads/maps', 'main', '', 'src/map.ts', ?, ?)",
        OTHER_ID,
        Date.now() - 300_000,
      );
      s.exec(
        "INSERT INTO ref_log (ref, old, new, agent_id, agent_owner_id, at, act) VALUES ('refs/heads/maps', ?, ?, ?, NULL, ?, ?)",
        ZERO_OID,
        C,
        OTHER_ID,
        Date.now() - 300_000,
        ActsSql.put(s, actOf(OTHER_ID, null, { login: "octo/mapper" })),
      );
    });
    const { engine } = fakeEngine((h) =>
      stored(h, {
        tips: h.commands.map((c) => ({
          oid: c.new,
          kind: "commit",
          peeled: null,
          subject: "Geo",
        })),
        // The engine's paths for a refs/for ref: against the default tip (overlap.rs wants).
        paths: [
          {
            ref: "refs/for/main",
            paths: ["src/geo.ts", "src/map.ts"],
            truncated: false,
          },
        ],
      }),
    );
    const answer = await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: "refs/for/main", old: ZERO_OID, new: B }],
      engine,
    );
    expect(answer).toEqual({
      report: {
        unpack: "ok",
        refs: [{ ref: "refs/for/main", ok: true }],
        messages: [
          "also changing these files: maps, by octo/mapper, pushed 5 min ago: src/map.ts",
        ],
        link: {
          text: "also changing these files: see maps compared with main",
          path: "/compare?base=main&head=maps",
        },
        links: [
          { text: "Opened pull request #1 (refs/for/main)", path: "/pull/1" },
        ],
      },
    });
  });

  it("names the newest of many other branches on its paths, and counts the rest", async () => {
    const names = Array.from(
      { length: 25 },
      (_, i) => `o${String(i).padStart(2, "0")}`,
    );
    const r = await repository("private", [
      ["refs/heads/main", A],
      ...names.map((n): [string, string] => [`refs/heads/${n}`, C]),
    ]);
    await sql(r.repoId, (s) => {
      OverlapsSql.forget(s);
      names.forEach((n, i) =>
        s.exec(
          "INSERT INTO overlap_branches (ref, base_ref, head_oid, paths, agent_id, pushed_at) VALUES (?, 'main', '', 'src/map.ts', ?, ?)",
          `refs/heads/${n}`,
          OTHER_ID,
          Date.now() - 330_000 + i, // within the week, o24 the newest
        ),
      );
    });
    const { engine } = fakeEngine((h) =>
      stored(h, {
        paths: [
          { ref: "refs/heads/geo", paths: ["src/map.ts"], truncated: false },
        ],
      }),
    );
    const answer = await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: "refs/heads/geo", old: ZERO_OID, new: B }],
      engine,
    );
    expect(answer).toEqual({
      report: {
        unpack: "ok",
        refs: [{ ref: "refs/heads/geo", ok: true }],
        messages: [
          // No push of theirs kept a login here: only when.
          ...["o24", "o23", "o22"].map(
            (n) =>
              `also changing these files: ${n}, pushed 5 min ago: src/map.ts`,
          ),
          "also changing these files: 22 more branches",
        ],
        link: {
          text: "also changing these files: see o24 compared with main",
          path: "/compare?base=main&head=o24",
        },
      },
    });
  });

  it("refuses an atomic push whole: no ref moves, the pack is garbage and the reservation is released", async () => {
    const r = await repository("private", [["refs/heads/main", A]]);
    const { engine, calls } = fakeEngine((h) => stored(h));
    expect(
      await push(
        await pushClaim(OWNER),
        r.name,
        [
          { ref: "refs/heads/main", old: B, new: C },
          { ref: "refs/heads/topic", old: ZERO_OID, new: B },
        ],
        engine,
        true,
      ),
    ).toEqual({
      report: {
        unpack: "ok",
        refs: [
          { ref: "refs/heads/main", error: "stale info" },
          { ref: "refs/heads/topic", error: "atomic push failed" },
        ],
      },
    });
    const key = calls[0]?.head.key;
    expect(
      await sql(r.repoId, (s) => ({
        topic: RefsSql.select(s, "refs/heads/topic"),
        packs: PacksSql.select(s).length,
        garbage: s.exec("SELECT key FROM pack_garbage").toArray(),
      })),
    ).toEqual({ topic: undefined, packs: 0, garbage: [{ key }] });
    await drain(r.repoId);
    expect(r.tenant.settles.map((s) => s.bytes)).toEqual([0]);
  });

  it("reports the engine's refusal as unpack's, and asks for the push again when the engine's class is too small", async () => {
    const r = await repository("private");
    const unpack = fakeEngine(() => ({
      ...stored({
        grant: "",
        scope: { read: [], keys: [], forget: [] },
        key: "",
        commands: [],
        objects: 0,
        bytes: 0,
        head: null,
        hooks: null,
        pathGrant: null,
      }),
      error: "missing necessary objects",
      stored: false,
      forgotten: ["r0/old.pack"],
    }));
    await sql(r.repoId, (s) =>
      s.exec(
        "INSERT INTO pack_work (name, due_at, cursor) VALUES ('forget', 0, ?)",
        JSON.stringify(["r0/old.pack"]),
      ),
    );
    const main = [{ ref: "refs/heads/main", old: ZERO_OID, new: A }];
    expect(
      await push(await pushClaim(OWNER), r.name, main, unpack.engine),
    ).toEqual({
      report: {
        unpack: "missing necessary objects",
        refs: [{ ref: "refs/heads/main", error: "unpacker error" }],
      },
    });
    const large = fakeEngine(() => ({
      kind: "too-large",
      error: "this repository needs a larger engine; push again",
      needsObjects: 3_000_000,
    }));
    expect(
      await push(await pushClaim(OWNER), r.name, main, large.engine),
    ).toEqual({
      report: {
        unpack: "this repository needs a larger engine; push again",
        refs: [{ ref: "refs/heads/main", error: "push again" }],
      },
    });
    // A refused push still drops the keys the engine retired.
    expect(await sql(r.repoId, (s) => PacksSql.selectForget(s))).toEqual([]);
    await drain(r.repoId);
    expect(r.tenant.settles.map((s) => s.bytes)).toEqual([0, 0]);
  });

  it("refuses an update that relied on a pack rewritten during the push", async () => {
    const r = await repository("private");
    const { engine } = fakeEngine((h) => stored(h, { used: ["r0/gone.pack"] }));
    expect(
      await push(
        await pushClaim(OWNER),
        r.name,
        [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
        engine,
      ),
    ).toEqual({
      report: {
        unpack: "ok",
        refs: [
          {
            ref: "refs/heads/main",
            error:
              "githost: the repository was repacked during this push; push again",
          },
        ],
      },
    });
  });

  it("commits a push whose packs a repack merged while the engine held it", async () => {
    const r = await repository("private");
    const old = `r${String(r.repoId)}/1-old.pack`;
    const repacked = `r${String(r.repoId)}/2-repacked.pack`;
    await sql(r.repoId, (s) => {
      listPack(
        s,
        {
          key: old,
          objects: 9,
          bytes: 900,
          duplicates: 0,
          agent: "x",
          cut: null,
          merged: null,
        },
        1,
      );
    });
    // The swap lands while the engine checks the push against `old` (jobs-ops.ts swapRepack).
    const { engine } = fakeEngine(async (h) => {
      await sql(r.repoId, (s) => {
        PacksSql.deletePack(s, old);
        listPack(
          s,
          {
            key: repacked,
            objects: 9,
            bytes: 800,
            duplicates: 0,
            agent: "githost",
            cut: null,
            merged: [old],
          },
          2,
        );
      });
      return stored(h, { used: [old] });
    });
    expect(
      await push(
        await pushClaim(OWNER),
        r.name,
        [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
        engine,
      ),
    ).toEqual({
      report: { unpack: "ok", refs: [{ ref: "refs/heads/main", ok: true }] },
    });
    expect(
      await sql(r.repoId, (s) => PacksSql.select(s).map((p) => p.key)),
    ).toEqual([repacked, expect.stringMatching(/\.pack$/)]);
  });

  it("commits a push whose packs were merged twice over, or into nothing, while the engine held it", async () => {
    // Battery "5 concurrent pushes": lane-0's pack went through two repacks before its commit. A
    // repack never drops an object (the output, or a kept pack, holds each), so a merged key, at any
    // depth, stands; only a rewrite's drops ask for the push again.
    const r = await repository("private");
    const key = (n: string): string => `r${String(r.repoId)}/${n}.pack`;
    const pack = (k: string, merged: string[] | null) => ({
      key: k,
      objects: 9,
      bytes: 900,
      duplicates: 0,
      agent: "x",
      cut: null,
      merged,
    });
    await sql(r.repoId, (s) => {
      listPack(s, pack(key("1-old"), null), 1);
      listPack(s, pack(key("1-empty"), null), 1);
    });
    // What swapRepack does, twice for one pack, and once with an output that held nothing.
    const repack = (
      s: SqlStorage,
      inputs: string[],
      out: string | undefined,
    ): void => {
      for (const k of inputs) {
        PacksSql.deletePack(s, k);
        PacksSql.insertGarbage(s, k, "repacked", Date.now());
      }
      if (out !== undefined) listPack(s, pack(out, inputs), 2);
    };
    const { engine } = fakeEngine(async (h) => {
      await sql(r.repoId, (s) => {
        repack(s, [key("1-old")], key("2-mid"));
        repack(s, [key("2-mid")], key("3-final"));
        repack(s, [key("1-empty")], undefined);
      });
      return stored(h, { used: [key("1-old"), key("1-empty")] });
    });
    expect(
      await push(
        await pushClaim(OWNER),
        r.name,
        [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
        engine,
      ),
    ).toEqual({
      report: { unpack: "ok", refs: [{ ref: "refs/heads/main", ok: true }] },
    });
  });

  describe("a push checked against a pack a rewrite replaced meanwhile", () => {
    // The rewrite dropped what was unreachable at its roots, and the engine may have found the
    // push's tip only in the old pack. Its copy lists it `merged`, which a repack's would make good;
    // a rewrite's mustn't.
    const REFUSED =
      "githost: the repository's storage was rewritten during this push; push again";
    const packOf = (repoId: number, n: number): string =>
      `r${String(repoId)}/${String(n)}-copy.pack`;

    /** A repository of one pack, and what a rewrite's swap does to its `n`th. */
    async function rewritable(): Promise<{
      name: string;
      repoId: number;
      rewrite: (n: number) => Promise<void>;
    }> {
      const { name, repoId } = await repository("private");
      await sql(repoId, (s) => {
        listPack(
          s,
          {
            key: packOf(repoId, 1),
            objects: 9,
            bytes: 900,
            duplicates: 0,
            agent: "x",
            cut: null,
            merged: null,
          },
          1,
        );
      });
      return {
        name,
        repoId,
        rewrite: (n) =>
          sql(repoId, (s) => {
            const old = packOf(repoId, n);
            PacksSql.replaceInPlace(s, old, {
              key: packOf(repoId, n + 1),
              objects: 5,
              bytes: 500,
              deduplicated: 0,
            });
            PacksSql.insertGarbage(s, old, "rewritten", Date.now());
            PacksSql.addRewritten(s, old);
          }),
      };
    }
    const toMain = [{ ref: "refs/heads/main", old: ZERO_OID, new: A }];

    it.each([
      ["held", "PACK the pushed objects"],
      // Past what RepoService holds (MAX_DIRECT): in R2, where the engine reads it each time.
      ["staged", "PACK" + "x".repeat(300 * 1024)],
    ])("lands once checked again, its pack %s", async (way, pack) => {
      const r = await rewritable();
      const { engine, calls } = fakeEngine(async (h) => {
        if (calls.length === 1) await r.rewrite(1);
        return stored(h);
      });
      expect(
        await push(
          await pushClaim(OWNER),
          r.name,
          toMain,
          engine,
          false,
          [],
          null,
          undefined,
          pack,
        ),
      ).toEqual({
        report: { unpack: "ok", refs: [{ ref: "refs/heads/main", ok: true }] },
      });
      const [first, second] = calls;
      if (first === undefined || second === undefined || calls.length !== 2)
        throw new Error(`${String(calls.length)} checks, not 2`);
      expect(first.head.scope.keys).toEqual([packOf(r.repoId, 1)]);
      // The same pack, against what's listed now: the engine finds an object only in a pack it's given.
      expect(second.head.scope.keys).toEqual([packOf(r.repoId, 2)]);
      expect(second.head).toMatchObject({
        key: first.head.key,
        commands: first.head.commands,
        objects: 5,
        bytes: 500,
      });
      expect([first.pack, second.pack]).toEqual(
        way === "held" ? [pack, pack] : ["", ""],
      );
      await sql(r.repoId, (s) => {
        expect(RefsSql.select(s, "refs/heads/main")?.oid).toBe(A);
        expect(PacksSql.select(s).map((p) => p.key)).toEqual([
          packOf(r.repoId, 2),
          first.head.key,
        ]);
        expect(
          s
            .exec("SELECT key FROM pack_garbage WHERE key = ?", first.head.key)
            .toArray(),
        ).toEqual([]);
        expect(s.exec("SELECT id FROM receives").toArray()).toEqual([]);
      });
    });

    it("is refused when only the old pack held what it needs", async () => {
      const r = await rewritable();
      const { engine, calls } = fakeEngine(async (h) => {
        if (calls.length > 1)
          return stored(h, {
            error: `missing object ${B}`,
            stored: false,
            tips: [],
            used: [],
          });
        await r.rewrite(1);
        return stored(h);
      });
      expect(
        await push(await pushClaim(OWNER), r.name, toMain, engine),
      ).toEqual({
        report: {
          unpack: "ok",
          refs: [{ ref: "refs/heads/main", error: REFUSED }],
        },
      });
      expect(calls).toHaveLength(2);
      await sql(r.repoId, (s) => {
        expect(RefsSql.select(s, "refs/heads/main")).toBeUndefined();
        // What its first check stored is collected.
        expect(
          s
            .exec(
              "SELECT key FROM pack_garbage WHERE key = ?",
              calls[0]?.head.key,
            )
            .toArray(),
        ).toHaveLength(1);
      });
    });

    it("has changed nothing when its client leaves between the checks", async () => {
      const r = await rewritable();
      const { engine, calls } = fakeEngine(async (h) => {
        if (calls.length > 1)
          throw new HttpError({ status: 400, message: "the client left" });
        await r.rewrite(1);
        return stored(h);
      });
      await expect(
        push(await pushClaim(OWNER), r.name, toMain, engine),
      ).rejects.toThrow();
      expect(calls).toHaveLength(2);
      const key = calls[0]?.head.key;
      await sql(r.repoId, (s) => {
        expect(RefsSql.select(s, "refs/heads/main")).toBeUndefined();
        expect(PacksSql.select(s).map((p) => p.key)).toEqual([
          packOf(r.repoId, 2),
        ]);
        expect(
          s.exec("SELECT key FROM pack_garbage WHERE key = ?", key).toArray(),
        ).toEqual([]);
        expect(
          s
            .exec("SELECT payload FROM actor_queue WHERE type = 'packs/settle'")
            .toArray(),
        ).toEqual([]);
        // Still there, for its expiry to collect what was stored and let its reservation go.
        expect(
          s.exec("SELECT pack_key, listed FROM receives").toArray(),
        ).toEqual([{ pack_key: key, listed: packOf(r.repoId, 2) }]);
      });
    });

    it("is given another check only by the claim that opened it, before it expires", async () => {
      const r = await rewritable();
      await sql(r.repoId, (s) => {
        PacksSql.insertReceive(s, {
          id: "open",
          packKey: packOf(r.repoId, 9),
          reservation: "res",
          exp: 1_000,
          sealHash: "opener",
          startedAt: 0,
          listed: ["before"],
        });
        const again = (seal: string | undefined, now: number): boolean =>
          PacksSql.relistReceive(s, "open", seal, ["after"], now);
        expect([
          again("another", 500),
          again(undefined, 500),
          again("opener", 1_001),
        ]).toEqual([false, false, false]);
        expect(s.exec("SELECT listed FROM receives").one()).toEqual({
          listed: "before",
        });
        expect(again("opener", 500)).toBe(true);
        expect(s.exec("SELECT listed FROM receives").one()).toEqual({
          listed: "after",
        });
        s.exec("DELETE FROM receives");
      });
    });

    it("is refused, never told to check again, when its RepoService is from before that", async () => {
      // For a few minutes after a deploy, the old RepoService calls the new RepoDomain.
      const r = await rewritable();
      const { engine, calls } = fakeEngine(async (h) => {
        await r.rewrite(1);
        return stored(h);
      });
      const before = new Proxy(env.RepoDomain, {
        get: (domains, name): unknown =>
          name === "getByName"
            ? (key: string) => ({
                fetch: (url: string, init: RequestInit & { body: string }) => {
                  const sent: unknown = JSON.parse(init.body);
                  if (typeof sent === "object" && sent !== null)
                    Reflect.deleteProperty(sent, "check");
                  return domains
                    .getByName(key)
                    .fetch(url, { ...init, body: JSON.stringify(sent) });
                },
              })
            : Reflect.get(domains, name),
      });
      expect(
        await push(
          await pushClaim(OWNER),
          r.name,
          toMain,
          engine,
          false,
          [],
          null,
          undefined,
          undefined,
          { ...env, RepoDomain: before },
        ),
      ).toEqual({
        report: {
          unpack: "ok",
          refs: [{ ref: "refs/heads/main", error: REFUSED }],
        },
      });
      expect(calls).toHaveLength(1);
    });

    it("is checked three times at most, then refused", async () => {
      const r = await rewritable();
      const { engine, calls } = fakeEngine(async (h) => {
        await r.rewrite(calls.length);
        return stored(h);
      });
      expect(
        await push(await pushClaim(OWNER), r.name, toMain, engine),
      ).toMatchObject({
        report: { refs: [{ ref: "refs/heads/main", error: REFUSED }] },
      });
      expect(calls).toHaveLength(3);
      await sql(r.repoId, (s) => {
        expect(RefsSql.select(s, "refs/heads/main")).toBeUndefined();
      });
    });
  });

  it("counts a push's pack as duplicated only for a pack listed after it opened, not one its check didn't use", async () => {
    // `used` (the packs the check relied on) as insertPack's `known` would count every
    // push to a repository of two packs or more as duplicated: its cut dropped, clones to the
    // engine, a repack after nearly every push. main passes the packs listed (state.packs).
    const r = await repository("private");
    const [p0, p1] = [1, 2].map(
      (n) => `r${String(r.repoId)}/${String(n)}-p.pack`,
    );
    await sql(r.repoId, (s) => {
      for (const key of [p0, p1])
        listPack(
          s,
          {
            key: key ?? "",
            objects: 9,
            bytes: 900,
            duplicates: 0,
            agent: "x",
            cut: null,
            merged: null,
          },
          1,
        );
    });
    const late = `r${String(r.repoId)}/3-late.pack`;
    const pushed = async (
      ref: string,
      during?: () => Promise<void>,
    ): Promise<{ duplicates: number; heads: string | null }> => {
      const { engine } = fakeEngine(async (h) => {
        await during?.();
        return stored(h, { used: [p1 ?? ""] });
      });
      await push(
        await pushClaim(OWNER),
        r.name,
        [{ ref, old: ZERO_OID, new: A }],
        engine,
      );
      return sql(r.repoId, (s) => {
        const [row] = s
          .exec<{ duplicates: number; heads: string | null }>(
            "SELECT duplicates, heads FROM packs WHERE key NOT IN (?, ?, ?) ORDER BY seq DESC LIMIT 1",
            p0 ?? "",
            p1 ?? "",
            late,
          )
          .toArray();
        if (row === undefined) throw new Error("no pack stored");
        return row;
      });
    };
    const clean = await pushed("refs/heads/main");
    expect(clean.duplicates, "only p1 used, both listed").toBe(0);
    expect(clean.heads, "its cut kept").not.toBeNull();
    // A pack listed while the push was out may share its objects.
    const raced = await pushed("refs/heads/other", () =>
      sql(r.repoId, (s) => {
        listPack(
          s,
          {
            key: late,
            objects: 1,
            bytes: 100,
            duplicates: 0,
            agent: "x",
            cut: null,
            merged: null,
          },
          1,
        );
      }),
    );
    expect(raced.duplicates).toBe(1);
    expect(raced.heads).toBeNull();
  });

  it("refuses a branch, or a refs/for ref, at anything but a commit, ref by ref", async () => {
    const r = await repository("private", [["refs/heads/main", A]]);
    const { engine, calls } = fakeEngine((h) =>
      stored(h, { tips: [{ oid: TREE, kind: "tree", peeled: null }] }),
    );
    expect(
      await push(
        await pushClaim(OWNER),
        r.name,
        [
          { ref: "refs/for/main", old: ZERO_OID, new: TREE },
          { ref: "refs/heads/odd", old: ZERO_OID, new: TREE },
        ],
        engine,
      ),
    ).toEqual({
      report: {
        unpack: "ok",
        refs: [
          {
            ref: "refs/for/main",
            error: "a pull request must point to a commit",
          },
          { ref: "refs/heads/odd", error: "branch must point to a commit" },
        ],
      },
    });
    expect(calls[0]?.head.commands.map((c) => c.ref)).toEqual([
      "refs/for/main",
      "refs/heads/odd",
    ]);
  });

  it("keeps whom a required review counts the pusher as, on the pull it opens and each head it pushes", async () => {
    const r = await repository("private", [["refs/heads/main", A]]);
    const { engine } = fakeEngine((h) =>
      stored(h, {
        tips: h.commands.map((c) => ({
          oid: c.new,
          kind: "commit",
          peeled: null,
          subject: "Add the thing",
        })),
      }),
    );
    const lead = { accountId: OTHER_ID, login: "other" };
    const kept = () =>
      sql(r.repoId, (s) => ({
        author: ActsSql.select(s, PullsSql.selectAct(s, 1)).roleFrom,
        pushers: [1, 2].map((n) => PullsSql.selectPusher(s, 1, n)?.countsAs),
      }));
    const claim = await pushClaim(OTHER);
    r.tenant.countsAs = lead;
    await push(
      claim,
      r.name,
      [{ ref: "refs/for/main", old: ZERO_OID, new: B }],
      engine,
    );
    r.tenant.countsAs = null;
    await push(
      claim,
      r.name,
      [{ ref: "refs/for/main", old: ZERO_OID, new: C }],
      engine,
    );
    expect(await kept()).toEqual({ author: lead, pushers: [lead, null] });
  });

  it("keeps another's auto-merge when the pusher may land the change, and turns it off past their branches or paths", async () => {
    const r = await repository("private", [["refs/heads/main", A]]);
    let paths_outside: PathsOutside[] = [];
    const { engine } = fakeEngine((h) =>
      stored(h, {
        paths_outside,
        tips: h.commands.map((c) => ({
          oid: c.new,
          kind: "commit",
          peeled: null,
          subject: "Add the thing",
        })),
      }),
    );
    const claim = await pushClaim(OTHER);
    /** Push `head` to the proposal, and whether its auto-merge is still on. */
    const keeps = async (head: string) => {
      const answer = await push(
        claim,
        r.name,
        [{ ref: "refs/for/main", old: ZERO_OID, new: head }],
        engine,
      );
      expect(answer).toMatchObject({
        report: { refs: [{ ref: "refs/for/main", ok: true }] },
      });
      return sql(r.repoId, (s) => ({
        head: PullsSql.selectRow(s, 1)?.headOid,
        on: MergeSql.selectAutoMerge(s, 1) !== null,
      }));
    };
    const arm = () =>
      sql(r.repoId, (s) => {
        MergeSql.putAutoMerge(
          s,
          1,
          {
            enabledBy: { accountId: OWNER_ID, ownerId: null },
            method: "merge",
            commitTitle: null,
            commitMessage: null,
          },
          actOf(OWNER_ID),
          Date.now(),
        );
      });
    await keeps(B);
    await arm();
    expect(await keeps(C)).toEqual({ head: C, on: true });
    r.tenant.refs = ["refs/heads/agent/*"];
    expect(await keeps(D)).toEqual({ head: D, on: false });

    // A proposal may hold anything, so a path-limited pusher's is judged by what it changes.
    r.tenant.refs = [];
    r.tenant.paths = ["docs/"];
    await arm();
    paths_outside = [{ ref: "refs/for/main" }];
    expect(await keeps("e".repeat(40))).toEqual({
      head: "e".repeat(40),
      on: true,
    });
    paths_outside = [{ ref: "refs/for/main", outside: ["src/x.ts"], count: 1 }];
    expect(await keeps("f".repeat(40))).toEqual({
      head: "f".repeat(40),
      on: false,
    });
    // Unread paths count as outside.
    await arm();
    paths_outside = [];
    expect(await keeps("9".repeat(40))).toEqual({
      head: "9".repeat(40),
      on: false,
    });
  });

  it("opens a pull request from a push to refs/for/<branch>, titled by the commit, and updates it on the next", async () => {
    const r = await repository("private", [["refs/heads/main", A]]);
    const subjects = new Map([
      [B, "Add the thing"],
      [C, "Add the thing, again"],
    ]);
    const { engine } = fakeEngine((h) =>
      stored(h, {
        tips: h.commands.map((c) => ({
          oid: c.new,
          kind: "commit",
          peeled: null,
          subject: subjects.get(c.new),
        })),
      }),
    );
    const claim = await pushClaim(OWNER);
    const forMain = (n: string) => [
      { ref: "refs/for/main", old: ZERO_OID, new: n },
    ];
    expect(await push(claim, r.name, forMain(B), engine)).toEqual({
      report: {
        unpack: "ok",
        refs: [{ ref: "refs/for/main", ok: true }],
        links: [
          { text: "Opened pull request #1 (refs/for/main)", path: "/pull/1" },
        ],
      },
    });
    const pull = () =>
      sql(r.repoId, (s) => {
        const row = PullsSql.selectRow(s, 1);
        return {
          headRef: row?.headRef,
          headOid: row?.headOid,
          baseRef: row?.baseRef,
          baseOid: row?.baseOid,
          topic: row?.topic,
          revision: row?.revision,
          title: IssuesSql.selectRow(s, 1)?.title,
          stored: RefsSql.select(s, "refs/for/main"),
          packs: PacksSql.select(s).length,
          advertised: GitSql.selectAdvertised(s, r.repoId, undefined, false),
        };
      });
    // No branch: refs/for/main isn't stored, the head is fetched at refs/pull/1/head, and the
    // pack the proposal alone brought is kept.
    expect(await pull()).toEqual({
      headRef: "",
      headOid: B,
      baseRef: "main",
      baseOid: A,
      topic: "",
      revision: 1,
      title: "Add the thing",
      stored: undefined,
      packs: 1,
      advertised: [
        { name: "refs/heads/main", oid: A },
        { name: "refs/pull/1/head", oid: B },
      ],
    });
    // The same author, base and topic again: the same pull, a new revision; its title stays.
    expect(await push(claim, r.name, forMain(C), engine)).toMatchObject({
      report: {
        refs: [{ ref: "refs/for/main", ok: true }],
        links: [
          { text: "Updated pull request #1 (refs/for/main)", path: "/pull/1" },
        ],
      },
    });
    expect(await pull()).toMatchObject({
      headOid: C,
      revision: 2,
      title: "Add the thing",
    });
    // Another topic is another pull, by the ref's %topic= or the push's -o topic=; -o title= names it.
    expect(
      await push(
        claim,
        r.name,
        [{ ref: "refs/for/main%topic=docs", old: ZERO_OID, new: B }],
        engine,
      ),
    ).toMatchObject({ report: { links: [{ path: "/pull/2" }] } });
    expect(
      await push(claim, r.name, forMain(B), engine, false, [
        "topic=tests",
        "title=Tests first",
        "description=Why: the suite.",
      ]),
    ).toMatchObject({ report: { links: [{ path: "/pull/3" }] } });
    expect(
      await sql(r.repoId, (s) => ({
        topics: [2, 3].map((n) => PullsSql.selectRow(s, n)?.topic),
        three: IssuesSql.selectRow(s, 3),
      })),
    ).toMatchObject({
      topics: ["docs", "tests"],
      three: { title: "Tests first", body: "Why: the suite." },
    });
    // Another author's push to the same base and topic opens their own.
    const writer = await pushClaim(OTHER);
    expect(await push(writer, r.name, forMain(C), engine)).toMatchObject({
      report: { links: [{ text: "Opened pull request #4 (refs/for/main)" }] },
    });
  });

  it("answers a push to refs/for/ended/… as for a branch that doesn't exist, whether or not the save is there", async () => {
    const saved = "ended/acme/bot/2026-12-21T10-00-00Z";
    const r = await repository("public", [
      ["refs/heads/main", A],
      ["refs/heads/" + saved, B],
    ]);
    const { engine } = fakeEngine((h) => stored(h));
    const none = saved.replace("10-00", "11-00");
    for (const base of [saved, none])
      expect(
        await push(
          await pushClaim(OWNER),
          r.name,
          [{ ref: "refs/for/" + base, old: ZERO_OID, new: C }],
          engine,
        ),
      ).toMatchObject({
        report: {
          refs: [
            {
              ref: "refs/for/" + base,
              error: `pull request failed: base branch ${base} doesn't exist`,
            },
          ],
        },
      });
    expect(await sql(r.repoId, (s) => PullsSql.selectRow(s, 1))).toBe(
      undefined,
    );
  });

  it("refuses a refs/for ref that names no branch, deletes, or proposes nothing, ref by ref; past 20, the push", async () => {
    const r = await repository("private", [["refs/heads/main", A]]);
    const { engine } = fakeEngine((h) => stored(h));
    const claim = await pushClaim(OWNER);
    expect(
      await push(
        claim,
        r.name,
        [
          { ref: "refs/for/%topic=x", old: ZERO_OID, new: B },
          { ref: "refs/for/main", old: B, new: ZERO_OID },
          { ref: "refs/for/nope", old: ZERO_OID, new: B },
          { ref: "refs/for/refs/heads/main%topic=same", old: ZERO_OID, new: A },
          { ref: "refs/pull/1/head", old: ZERO_OID, new: B },
        ],
        engine,
      ),
    ).toEqual({
      report: {
        unpack: "ok",
        refs: [
          {
            ref: "refs/for/%topic=x",
            error: "bad pull request ref; push to refs/for/<branch>",
          },
          {
            ref: "refs/for/main",
            error: "nothing to delete: refs/for/* is not stored",
          },
          {
            ref: "refs/for/nope",
            error: "pull request failed: base branch nope doesn't exist",
          },
          {
            ref: "refs/for/refs/heads/main%topic=same",
            error: "pull request failed: no commits between main and " + A,
          },
          {
            ref: "refs/pull/1/head",
            error:
              "refs/pull/* is the pull requests': push to refs/for/<branch> to propose a change",
          },
        ],
      },
    });
    // Nothing opened, so nothing was kept.
    expect(
      await sql(r.repoId, (s) => ({
        pull: PullsSql.selectRow(s, 1),
        packs: PacksSql.select(s).length,
      })),
    ).toEqual({ pull: undefined, packs: 0 });
    const many = Array.from({ length: 21 }, (_, i) => ({
      ref: "refs/for/main%topic=t" + String(i),
      old: ZERO_OID,
      new: B,
    }));
    const { engine: unused, calls } = fakeEngine((h) => stored(h));
    const refused = await push(claim, r.name, many, unused);
    expect(refused).toMatchObject({
      report: {
        refs: many.map((c) => ({
          ref: c.ref,
          error: "this host accepts at most 20 refs/for refs in one push",
        })),
      },
    });
    expect(calls).toHaveLength(0);
  });

  it("refuses before any byte: signed out, a reader, and a payer over its limit", async () => {
    const r = await repository("public");
    const { engine, calls } = fakeEngine((h) => stored(h));
    const main = [{ ref: "refs/heads/main", old: ZERO_OID, new: A }];
    expect(await push(await pushClaim(null), r.name, main, engine)).toEqual({
      refused: "auth",
      message: "authentication required",
    });
    r.tenant.role = "read";
    expect(
      await push(await pushClaim(OTHER), r.name, main, engine),
    ).toMatchObject({
      refused: "forbidden",
    });
    r.tenant.overLimit = true;
    // As a report, whose words git prints: it shows only the number of a push's own 403.
    expect(await push(await pushClaim(OWNER), r.name, main, engine)).toEqual({
      report: {
        unpack: "acme is over its storage limit",
        refs: [{ ref: "refs/heads/main", error: "storage limit" }],
      },
    });
    expect(calls).toEqual([]);
  });

  it("lets a payer over its limit delete a branch, and refuses a push that also writes one", async () => {
    const r = await repository("private", [
      ["refs/heads/main", A],
      ["refs/heads/old", A],
    ]);
    r.tenant.overLimit = true;
    const { engine } = fakeEngine((h) =>
      h.commands.every((c) => c.new === ZERO_OID)
        ? stored(h, { stored: false, objects: 0, bytes: 0 })
        : stored(h),
    );
    const gone = { ref: "refs/heads/old", old: A, new: ZERO_OID };
    expect(
      await push(
        await pushClaim(OWNER),
        r.name,
        [gone, { ref: "refs/heads/more", old: ZERO_OID, new: B }],
        engine,
      ),
    ).toMatchObject({
      report: {
        refs: [{ error: "storage limit" }, { error: "storage limit" }],
      },
    });
    expect(
      await push(await pushClaim(OWNER), r.name, [gone], engine),
    ).toMatchObject({ report: { refs: [{ ref: gone.ref, ok: true }] } });
    expect(r.tenant.reserved.at(-1)).toBe(0);
  });

  it("says once why a token kept back many branches and tags, with how many and every permission it takes", async () => {
    const r = await repository("private");
    const outside = [".githost/config", ".github/workflows/ci.yml"];
    // v0 to v4 hold a workflow and a config, v5 to v8 couldn't be judged, and the rest are fine.
    const { engine } = fakeEngine((h) =>
      stored(h, {
        paths_outside: h.commands.map(({ ref }) => {
          const n = Number(/\d+$/.exec(ref)?.[0] ?? 0);
          return n < 5
            ? { ref, outside, count: 2 }
            : n < 9
              ? { ref, unknown: true }
              : { ref };
        }),
      }),
    );
    const tags = Array.from({ length: 13 }, (_, i) => ({
      ref: "refs/tags/v" + String(i),
      old: ZERO_OID,
      new: A,
    }));
    const narrow: Principal = {
      ...OTHER,
      token: {
        id: "t",
        scopes: { contents: "write" },
        repos: "all",
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
      credential: { kind: "token", id: "t", expiresAt: null },
    };
    const commands = [
      { ref: "refs/heads/main", old: ZERO_OID, new: A },
      ...tags,
    ];
    const got = await push(await pushClaim(narrow), r.name, commands, engine);
    const lacks = "needs administration: write and workflows: write: see above";
    expect(got).toMatchObject({
      report: {
        refs: [
          { ref: "refs/heads/main", error: lacks, code: "token_limit" },
          ...tags.map(({ ref }, i) =>
            i < 5
              ? { ref, error: lacks, code: "token_limit" }
              : i < 9
                ? { ref, error: "not checked: see above", code: "token_limit" }
                : { ref, ok: true },
          ),
        ],
      },
    });
    const said = JSON.stringify(got);
    expect(said).toContain(
      "githost: 1 branch and 5 tags were refused for one reason: this token lacks administration: write and workflows: write, which changing files such as .githost/config and .github/workflows/ci.yml takes (create a token with administration: write and workflows: write)",
    );
    expect(said).toMatch(
      /githost: 4 tags were refused for one reason: githost can't tell whether [^"]* or push fewer branches and tags at a time\)"/,
    );
    // Whoever's push was refused reads that first, before what became of the tags that came.
    const about = said.indexOf("4 tags in this push got no events");
    expect(about).toBeGreaterThan(said.lastIndexOf("refused for one reason"));
  });

  it("holds a token without workflows: write off each path that runs with secrets, and lets one with it through", async () => {
    const r = await repository("private");
    const paths = [
      ".github/workflows/x.yml",
      ".githost/workflows/x.yml",
      ".githost/mods/",
      ".githost/register.ts",
    ];
    // The engine finds each branch's one change outside what may change: branch i changes paths[i].
    const { engine, calls } = fakeEngine((h) =>
      stored(h, {
        paths_outside: h.commands.map(({ ref }) => {
          const path = paths[Number(ref.slice(-1))];
          return h.pathGrant === null || path === undefined
            ? { ref }
            : { ref, outside: [path], count: 1 };
        }),
      }),
    );
    const withToken = (scopes: ClaimsToken["scopes"]): Principal => ({
      ...OTHER,
      token: {
        id: "t",
        scopes,
        repos: "all",
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
      credential: { kind: "token", id: "t", expiresAt: null },
    });
    const branches = paths.map((_, i) => ({
      ref: "refs/heads/b" + String(i),
      old: ZERO_OID,
      new: A,
    }));
    // One at a time: past three, a push says one cause once.
    for (const [i, path] of paths.entries())
      expect(
        await push(
          await pushClaim(withToken({ contents: "write" })),
          r.name,
          branches.slice(i, i + 1),
          engine,
        ),
      ).toMatchObject({
        report: {
          refs: [
            {
              ref: "refs/heads/b" + String(i),
              error: `this token lacks workflows: write, which changing ${path} takes (create a token with workflows: write)`,
              code: "token_limit",
            },
          ],
        },
      });
    expect(calls[0]?.head.pathGrant).toEqual({
      s: [],
      n: [
        ".github/workflows/",
        ".githost/workflows/",
        ".githost/mods/",
        ".githost/register.ts",
        ".githost/config",
      ],
    });
    const wide = await push(
      await pushClaim(withToken({ contents: "write", workflows: "write" })),
      r.name,
      branches,
      engine,
    );
    // Still held off the repository's config, which takes administration: write.
    expect(calls.at(-1)?.head.pathGrant).toEqual({
      s: [],
      n: [".githost/config"],
    });
    expect(wide).toMatchObject({
      report: {
        refs: branches.map(({ ref }) => ({ ref, ok: true })),
      },
    });
  });

  it("hands a path-limited writer's scopes to the engine and refuses a branch that leaves them", async () => {
    const r = await repository("private");
    r.tenant.paths = ["docs/"];
    const { engine, calls } = fakeEngine((h) =>
      stored(h, {
        paths_outside: [
          { ref: "refs/heads/main", outside: ["src/main.rs"], count: 2 },
        ],
      }),
    );
    const got = await push(
      await pushClaim(OTHER),
      r.name,
      [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
      engine,
    );
    expect(calls[0]?.head.pathGrant).toEqual({ s: [["docs/"]] });
    expect(JSON.stringify(got)).toContain("src/main.rs");
    expect(JSON.stringify(got)).toContain("(and 1 more)");
    expect(JSON.stringify(got)).not.toContain('"ok":true');
  });

  it("tells a path-limited writer refused after a criss-cross merge what to do about it", async () => {
    const r = await repository("private");
    r.tenant.paths = ["docs/"];
    const { engine } = fakeEngine((h) =>
      stored(h, {
        paths_outside: [
          {
            ref: "refs/heads/main",
            outside: ["src/main.rs"],
            count: 1,
            crissCross: true,
          },
        ],
      }),
    );
    const got = await push(
      await pushClaim(OTHER),
      r.name,
      [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
      engine,
    );
    expect(JSON.stringify(got)).toContain("src/main.rs");
    expect(JSON.stringify(got)).toContain(
      "merge the default branch's latest commit into it and push again",
    );
    expect(JSON.stringify(got)).not.toContain('"ok":true');
  });

  it("takes a path-limited writer's proposal whatever it changes, and starts its runs", async () => {
    const r = await repository("private", [["refs/heads/main", A]]);
    r.tenant.paths = ["docs/"];
    let paths_outside: PathsOutside[] = [];
    const { engine, calls } = fakeEngine((h) => stored(h, { paths_outside }));
    const proposed = async (head: string, outside: PathsOutside[]) => {
      paths_outside = outside;
      const got = await push(
        await pushClaim(OTHER),
        r.name,
        [{ ref: "refs/for/main", old: ZERO_OID, new: head }],
        engine,
      );
      // Anyone may propose anything: it's never refused for its paths.
      expect(JSON.stringify(got)).toContain('"ok":true');
      return sql(r.repoId, (s) =>
        s
          .exec<{ body: string }>(
            "SELECT body FROM ci_dispatches ORDER BY created_at DESC, rowid DESC LIMIT 1",
          )
          .toArray()
          .map((d) => d.body.includes(head)),
      );
    };
    const ref = "refs/for/main";
    const workflow = [".github/workflows/ci.yml"];
    expect(await proposed(B, [{ ref, outside: workflow, count: 1 }])).toEqual([
      true,
    ]);
    expect(calls[0]?.head.pathGrant).toEqual({ s: [["docs/"]] });
    expect(await proposed(C, [{ ref }])).toEqual([true]);
    expect(await proposed(B, [])).toEqual([true]);
  });

  it("restores a kept tip for a path-limited writer only to a new ref, and only one a branch or a tag held", async () => {
    const r = await repository("private", [["refs/heads/main", A]]);
    r.tenant.paths = ["docs/"];
    // B was a branch's tip, deleted; C was only another ref's, so nobody's access to it was checked.
    const seqs = await sql(r.repoId, (s) => {
      const at = (name: string, old: string, next: string, now: number) =>
        RefsSql.apply(
          s,
          [{ name, old, new: next }],
          {
            act: actOf(OWNER_ID, null, { login: "octo" }),
            reason: "push",
            session: null,
          },
          now,
          true,
        );
      at("refs/heads/gone", ZERO_OID, B, 1);
      at("refs/heads/gone", B, ZERO_OID, Date.now());
      at("refs/notes/odd", ZERO_OID, C, 1);
      at("refs/notes/odd", C, ZERO_OID, Date.now());
      return s
        .exec<{ seq: number }>("SELECT seq FROM kept_tips ORDER BY seq")
        .toArray()
        .map((k) => k.seq);
    });
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: OTHER,
    });
    const restore = (seq: number | undefined, body: unknown) =>
      domain(r.repoId).fetch(
        "https://repo/refs/kept/" + String(seq) + "/restore",
        {
          method: "POST",
          headers: { authorization: "Bearer " + seal },
          body: JSON.stringify(body),
        },
      );
    const refused = await restore(seqs[1], { ref: "refs/heads/again" });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain(
      "hasn't been the tip of a branch or a tag",
    );
    expect((await restore(seqs[0], { ref: "refs/heads/again" })).status).toBe(
      200,
    );
    // Over a ref that's there, even its own: it may undo someone's changes.
    await sql(r.repoId, (s) => {
      s.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/gone', ?, NULL)",
        C,
      );
    });
    const over = await restore(seqs[0], {});
    expect(over.status).toBe(403);
    expect(await over.text()).toContain("restore this tip to a new ref");
  });

  it("gives a path-limited writer nothing from a commit in the middle of a push: no branch or tag", async () => {
    const r = await repository("private", [["refs/heads/main", A]]);
    r.tenant.paths = ["docs/"];
    let paths_outside: PathsOutside[] = [];
    const { engine } = fakeEngine((h) => stored(h, { paths_outside }));
    const claim = await pushClaim(OTHER);
    const send = async (ref: string, old: string, to: string) =>
      JSON.stringify(
        await push(claim, r.name, [{ ref, old, new: to }], engine),
      );
    const wasTip = (oid: string) =>
      sql(r.repoId, (s) => RefsSql.wasTip(s, oid).ok);
    // One push of B (adds a workflow) and C (takes it out): only C is checked, and only C was a tip.
    paths_outside = [{ ref: "refs/heads/main" }];
    expect(await send("refs/heads/main", A, C)).toContain('"ok":true');
    expect([await wasTip(B), await wasTip(C)]).toEqual([false, true]);
    // B is in main's history, so the engine finds nothing new in it, and says whose word it took.
    const excused = { base: B, path: ".github/workflows/ci.yml" };
    for (const ref of ["refs/heads/x", "refs/tags/v1"]) {
      paths_outside = [{ ref, excused }];
      const got = await send(ref, ZERO_OID, B);
      expect(got).toContain("rebase onto the default branch's latest commit");
      expect(got).toContain(".github/workflows/ci.yml");
      expect(await sql(r.repoId, (s) => RefsSql.select(s, ref))).toBe(
        undefined,
      );
    }
    // As a proposal it opens: a pull's head is no branch, so it's no place to start one either.
    paths_outside = [{ ref: "refs/for/main", excused }];
    expect(await send("refs/for/main", ZERO_OID, B)).toContain('"ok":true');
    expect(await wasTip(B)).toBe(false);
    // A base that was a tip is fine, and a new branch at a tip needs no word from the engine.
    paths_outside = [{ ref: "refs/heads/y", excused: { ...excused, base: C } }];
    expect(await send("refs/heads/y", ZERO_OID, "d".repeat(40))).toContain(
      '"ok":true',
    );
    paths_outside = [];
    expect(await send("refs/heads/z", ZERO_OID, C)).toContain('"ok":true');
    // Moving a branch there isn't: it may undo what the branch has.
    expect(await send("refs/heads/y", "d".repeat(40), A)).toContain(
      "more than githost checks",
    );
  });

  it("refuses a path-limited writer's tag that holds changes outside its paths, or that the engine didn't check", async () => {
    const tagged = async (paths_outside: PathsOutside[]) => {
      const r = await repository("private");
      r.tenant.paths = ["docs/"];
      const { engine } = fakeEngine((h) => stored(h, { paths_outside }));
      const got = await push(
        await pushClaim(OTHER),
        r.name,
        [{ ref: "refs/tags/v1", old: ZERO_OID, new: A }],
        engine,
      );
      const ref = await sql(r.repoId, (s) => RefsSql.select(s, "refs/tags/v1"));
      return { got: JSON.stringify(got), made: ref?.oid === A };
    };
    const outside = await tagged([
      {
        ref: "refs/tags/v1",
        outside: [".github/workflows/ci.yml"],
        count: 1,
      },
    ]);
    expect(outside.got).toContain("this changes .github/workflows/ci.yml");
    expect(outside.made).toBe(false);
    const unchecked = await tagged([]);
    expect(unchecked.got).toContain("more than githost checks");
    expect(unchecked.made).toBe(false);
    const inside = await tagged([{ ref: "refs/tags/v1" }]);
    expect(inside.got).toContain('"ok":true');
    expect(inside.made).toBe(true);
  });

  it("releases a receive no commit took when it expires, and a late commit is told its window passed", async () => {
    const r = await repository("private");
    const { engine } = fakeEngine((h) => stored(h));
    // The engine answers only after the receive expired and a start swept it: the expiry runs first.
    const slow: EnginePort = {
      ...engine,
      domain: {
        ...engine.domain,
        receivePack: async (access, head, pack) => {
          await sql(r.repoId, (s) => {
            const { exp } = s
              .exec<{ exp: number }>("SELECT exp FROM receives")
              .one();
            ReceivesOps.sweepReceives(s, exp + 1);
          });
          await drain(r.repoId);
          return engine.domain.receivePack(access, head, pack);
        },
      },
    };
    expect(
      await push(
        await pushClaim(OWNER),
        r.name,
        [{ ref: "refs/heads/main", old: ZERO_OID, new: A }],
        slow,
      ),
    ).toEqual({
      report: {
        unpack: tookTooLong(),
        refs: [{ ref: "refs/heads/main", error: "upload window passed" }],
      },
    });
    expect(
      await sql(r.repoId, (s) => ({
        main: RefsSql.select(s, "refs/heads/main"),
        garbage: s.exec("SELECT reason FROM pack_garbage").toArray(),
      })),
    ).toEqual({ main: undefined, garbage: [{ reason: "receive expired" }] });
    expect(r.tenant.settles.map((s) => s.bytes)).toEqual([0]);
  });
});

describe("push hooks on a push", () => {
  const MAIN = "refs/heads/main";
  const REGISTER = "e".repeat(40);
  const GITHOST_TREE = "f".repeat(40);
  const HOOK = {
    name: "no-secrets",
    event: "pre-receive",
    ref: null,
    paths: ["**"],
    from: null,
    content: false,
    partial: false,
    catches: false,
    work: false,
  };

  /** The hooks leaf: answers per route, and every call it took. */
  function fakeLeaf(answers: {
    register?: unknown;
    push?: (input: { refs: { ref: string; hooks: number[] }[] }) => unknown;
  }): {
    leaf: HooksService;
    calls: {
      path: string;
      body: { mods: { code: string; input?: unknown }[] };
    }[];
  } {
    const calls: {
      path: string;
      body: { mods: { code: string; input?: unknown }[] };
    }[] = [];
    return {
      calls,
      leaf: {
        fetch: async (url, init) => {
          const path = new URL(url).pathname;
          const body = JSON.parse(init.body) as {
            mods: {
              code: string;
              input?: { refs: { ref: string; hooks: number[] }[] };
            }[];
          };
          const input = body.mods[0]?.input;
          calls.push({ path, body });
          const result =
            path === "/register"
              ? answers.register
              : path === "/pre-receive" &&
                  answers.push !== undefined &&
                  input !== undefined
                ? answers.push(input)
                : undefined;
          const answer =
            result === "timeout"
              ? {
                  ran: false,
                  why: "timeout",
                  message: "timed out after 5 s",
                  ms: 5000,
                }
              : { ran: true, result, ms: 7 };
          return {
            ok: true,
            status: 200,
            // An answer for each mod, in their order.
            json: async () => body.mods.map(() => answer),
          };
        },
      },
    };
  }

  /** The engine's answer for a push to main that brings the mod triage.ts. */
  const registering = (h: EngineReceiveHead, outside = false) =>
    stored(h, {
      hooks: {
        githost: {
          ref: MAIN,
          tree: GITHOST_TREE,
          outside,
          mods: [
            {
              name: "triage.ts",
              oid: REGISTER,
              source: "export default (h: unknown) => h;",
            },
          ],
        },
      },
    });

  /** A repository whose main registered HOOK, by an admin's push. */
  async function registered(visibility: "private" | "public" = "private") {
    const r = await repository(visibility);
    r.tenant.role = "admin";
    const { leaf } = fakeLeaf({ register: { hooks: [HOOK] } });
    const { engine } = fakeEngine((h) => registering(h));
    const got = JSON.stringify(
      await push(
        await pushClaim(OWNER),
        r.name,
        [{ ref: MAIN, old: ZERO_OID, new: A }],
        engine,
        false,
        [],
        2048,
        leaf,
      ),
    );
    expect(got).toContain('"ok":true');
    r.tenant.role = "write";
    return r;
  }

  it("registers an admin's mod with the update that brings it, stripped, and counts it", async () => {
    const r = await repository("private");
    r.tenant.role = "admin";
    const { leaf, calls } = fakeLeaf({ register: { hooks: [HOOK] } });
    const { engine } = fakeEngine((h) => registering(h));
    await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: MAIN, old: ZERO_OID, new: A }],
      engine,
      false,
      [],
      2048,
      leaf,
    );
    expect(calls.map((c) => c.path)).toEqual(["/register"]);
    // Stripped to JavaScript: the type annotation is gone.
    expect(calls[0]?.body.mods[0]?.code).not.toContain(": unknown");
    const stored = await sql(r.repoId, (s) => ({
      mods: PushHooksSql.selectMods(s),
      day: PushHooksSql.selectRegistering(s, Date.now()),
    }));
    expect(stored.mods).toEqual([
      {
        file: "triage.ts",
        bundle: REGISTER,
        hooks: [{ ...HOOK, name: "triage/no-secrets", work: false }],
        permissions: null,
      },
    ]);
    expect(stored.day.count).toBe(1);
    // In the audit log too, by whoever pushed it.
    const logged = await sql(r.repoId, (s) =>
      s
        .exec<{ entry: string }>(
          "SELECT entry FROM audit_log WHERE json_extract(entry, '$.what') = 'mods'",
        )
        .toArray()
        .map((e): unknown => JSON.parse(e.entry)),
    );
    expect(logged).toMatchObject([
      {
        by: { id: OWNER.id },
        on: { kind: "repository", id: r.repoId },
        before: null,
        after: {
          file: REGISTER,
          permissions: MODS_DEFAULT_PERMISSIONS,
          declared: false,
          starts: [],
          commit: A,
          pull: null,
        },
      },
    ]);
  });

  it("queues no notice of the starts it names, which the push says itself", async () => {
    const r = await repository("private");
    r.tenant.role = "admin";
    const start = { ...HOOK, event: "issues.opened", start: "octo/fixer" };
    const { leaf } = fakeLeaf({ register: { hooks: [start] } });
    const { engine } = fakeEngine((h) => registering(h));
    await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: MAIN, old: ZERO_OID, new: A }],
      engine,
      false,
      [],
      2048,
      leaf,
    );
    const got = await sql(r.repoId, (s) => ({
      starts: PushHooksSql.selectMods(s).flatMap((m) =>
        m.hooks.map((h) => h.start),
      ),
      queued: s
        .exec("SELECT 1 FROM actor_queue WHERE type = 'pushhooks/landed'")
        .toArray(),
    }));
    expect(got).toEqual({ starts: ["octo/fixer"], queued: [] });
  });

  it("judges a writer's push by the registration: the matchers go to the engine, a refusal refuses the ref and is recorded", async () => {
    const r = await registered();
    const { leaf, calls } = fakeLeaf({
      push: (input) =>
        input.refs.map((x) => ({
          ref: x.ref,
          verdict: { refuse: "a secret in x.env", by: "no-secrets" },
          runs: [
            {
              hook: "no-secrets",
              outcome: "refuse",
              message: "a secret in x.env",
              ms: 3,
            },
          ],
          logs: ["looked at 1 file"],
        })),
    });
    const fe = fakeEngine((h) =>
      stored(h, {
        hooks: {
          refs: [
            {
              ref: "refs/heads/topic",
              changes: [{ path: "x.env", status: "A", new_oid: B, m: [0] }],
            },
          ],
        },
      }),
    );
    const got = (await push(
      await pushClaim(OTHER),
      r.name,
      [{ ref: "refs/heads/topic", old: ZERO_OID, new: B }],
      fe.engine,
      false,
      [],
      2048,
      leaf,
    )) as { report: { refs: unknown[]; messages?: string[] } };
    expect(fe.calls[0]?.head.hooks).toEqual({
      m: [{ p: ["**"], c: false }],
    });
    expect(calls.map((c) => c.path)).toEqual(["/pre-receive"]);
    expect(got.report.refs).toEqual([
      {
        ref: "refs/heads/topic",
        error: "refused by mod triage/no-secrets: a secret in x.env",
      },
    ]);
    // The hook's logs, then its refusal (main's order), then whom to ask.
    expect(got.report.messages).toEqual([
      "triage.ts: looked at 1 file",
      "mod triage/no-secrets refused refs/heads/topic:",
      "  a secret in x.env",
      `githost: acme set up this mod, so ask acme if it's wrong about this. What this mod does: ${env.PUBLIC_ORIGIN}/acme/${r.name}/mods/triage`,
    ]);
    const after = await sql(r.repoId, (s) => ({
      ref: RefsSql.select(s, "refs/heads/topic"),
      runs: PushHooksSql.selectRuns(s, 10, null, true),
    }));
    expect(after.ref).toBeUndefined();
    expect(after.runs.map((x) => [x.agent, x.hook, x.outcome])).toEqual([
      ["other", "triage/no-secrets", "refuse"],
    ]);
  });

  /** An agent whose session is open: its computer pushes with this token, late or not. */
  const agent: Principal = {
    kind: "agent",
    id: 2 ** 40 + 5,
    login: "helper",
    owner: OWNER_ID,
    chain: [OWNER_ID],
    token: null,
    credential: { kind: "session" },
    session: "sess-1",
    grantVersion: 2,
  };

  it("takes a private repository's saved work whatever the hooks say, judges a push's other branches, and refuses a token in a save (#691)", async () => {
    const r = await registered();
    // A hook on every branch that refuses everything.
    const { leaf, calls } = fakeLeaf({
      push: (input) =>
        input.refs.map((x) => ({
          ref: x.ref,
          verdict: { refuse: "nothing goes in", by: "no-secrets" },
          runs: [],
          logs: [],
        })),
    });
    const fe = fakeEngine((h) =>
      stored(h, {
        hooks: {
          refs: h.commands.map(({ ref }) => ({
            ref,
            changes: [{ path: "x.env", status: "A", new_oid: B, m: [0] }],
          })),
        },
      }),
    );
    const send = async (who: Principal, refs: readonly string[]) =>
      (
        (await push(
          await pushClaim(who),
          r.name,
          refs.map((ref) => ({ ref, old: ZERO_OID, new: B })),
          fe.engine,
          false,
          [],
          2048,
          leaf,
        )) as { report: { refs: unknown[] } }
      ).report.refs;
    // A stopped agent's last work.
    const stopped = "refs/heads/ended/helper/20261221T000000Z";
    expect(
      await send({ ...agent, stopped: { at: 1_700_000_000_000, by: "mona" } }, [
        stopped,
      ]),
    ).toEqual([{ ref: stopped, ok: true }]);
    // What an agent's computer still held when it came back, pushed with its old session's token.
    const late = "refs/heads/ended/helper/20261221T010000Z";
    expect(await send(agent, [late])).toEqual([{ ref: late, ok: true }]);
    // A codespace's, once its person's access ended.
    const kept = "refs/heads/ended/mona/harbor-3/20261221T000000Z";
    expect(
      await send(
        {
          ...user(OTHER_ID, "mona"),
          token: {
            id: "keep:k-1",
            scopes: { contents: "write" },
            repos: [r.repoId],
            refs: [kept, kept + "-*"],
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
          credential: { kind: "keep", codespace: "cs-1", repo: r.repoId },
        },
        [kept],
      ),
    ).toEqual([{ ref: kept, ok: true }]);
    // The hooks weren't asked about any of them.
    expect(calls).toEqual([]);
    // Beside another branch, only that branch is judged.
    const beside = "refs/heads/ended/helper/20261221T020000Z";
    expect(await send(agent, [beside, "refs/heads/topic"])).toEqual([
      { ref: beside, ok: true },
      {
        ref: "refs/heads/topic",
        error: "refused by mod triage/no-secrets: nothing goes in",
      },
    ]);
    expect(
      calls.map((c) => {
        const judged = c.body.mods[0]?.input as
          | { refs: { ref: string }[] }
          | undefined;
        return judged?.refs.map((x) => x.ref);
      }),
    ).toEqual([["refs/heads/topic"]]);
    // Push protection still reads a save: a githost token in one refuses it.
    const spy = vi
      .spyOn(env.CredentialLeakedQueue, "sendBatch")
      .mockResolvedValue({
        metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      });
    onTestFinished(() => spy.mockRestore());
    const holding = fakeEngine((h) =>
      stored(h, {
        error: "this write holds githost credentials (1 found)",
        stored: false,
        tokens: [{ account: 9401, hash: "1".repeat(64), object: B, commit: B }],
      }),
    );
    const secret = "refs/heads/ended/helper/20261221T030000Z";
    expect(
      await push(
        await pushClaim(agent),
        r.name,
        [{ ref: secret, old: ZERO_OID, new: B }],
        holding.engine,
        false,
        [],
        2048,
        leaf,
      ),
    ).toMatchObject({
      report: {
        refs: [
          {
            ref: secret,
            error: "push declined due to repository rule violations",
          },
        ],
      },
    });
  });

  it("judges a public repository's saved work as any branch, since anyone can read it (#691)", async () => {
    const r = await registered("public");
    const { leaf } = fakeLeaf({
      push: (input) =>
        input.refs.map((x) => ({
          ref: x.ref,
          verdict: { refuse: "names a home folder", by: "no-secrets" },
          runs: [],
          logs: [],
        })),
    });
    const { engine } = fakeEngine((h) =>
      stored(h, {
        hooks: {
          refs: h.commands.map(({ ref }) => ({
            ref,
            changes: [{ path: "x.env", status: "A", new_oid: B, m: [0] }],
          })),
        },
      }),
    );
    const ref = "refs/heads/ended/helper/20261221T000000Z";
    expect(
      await push(
        await pushClaim(agent),
        r.name,
        [{ ref, old: ZERO_OID, new: B }],
        engine,
        false,
        [],
        2048,
        leaf,
      ),
    ).toMatchObject({
      report: {
        refs: [
          {
            ref,
            error: "refused by mod triage/no-secrets: names a home folder",
          },
        ],
      },
    });
  });

  it("refuses a push whose hooks time out, failing closed", async () => {
    const r = await registered();
    const { leaf } = fakeLeaf({ push: () => "timeout" });
    const fe = fakeEngine((h) =>
      stored(h, {
        hooks: {
          refs: [
            {
              ref: "refs/heads/topic",
              changes: [{ path: "a", status: "A", m: [0] }],
            },
          ],
        },
      }),
    );
    const got = JSON.stringify(
      await push(
        await pushClaim(OTHER),
        r.name,
        [{ ref: "refs/heads/topic", old: ZERO_OID, new: B }],
        fe.engine,
        false,
        [],
        2048,
        leaf,
      ),
    );
    expect(got).toContain('"error":"refused: triage.ts failed: ');
    expect(got).toContain("the hook no-secrets timed out after 5 s");
  });

  it("takes -o githost.hooks=skip from an admin only, refusing a writer's or any other value before reserving", async () => {
    const r = await registered();
    const reservedBefore = r.tenant.reserved.length;
    const { leaf, calls } = fakeLeaf({ push: () => [] });
    const fe = fakeEngine((h) =>
      stored(h, {
        hooks: {
          refs: [
            {
              ref: "refs/heads/topic",
              changes: [{ path: "a", status: "A", m: [0] }],
            },
          ],
        },
      }),
    );
    const topic = [{ ref: "refs/heads/topic", old: ZERO_OID, new: B }];
    const as = async (who: Principal, options: string[]) =>
      JSON.stringify(
        await push(
          await pushClaim(who),
          r.name,
          topic,
          fe.engine,
          false,
          options,
          2048,
          leaf,
        ),
      );
    expect(await as(OTHER, ["githost.hooks=skip"])).toContain(
      "only a repository admin can push without the hooks",
    );
    expect(await as(OTHER, ["githost.hooks=off"])).toContain(
      "-o githost.hooks=off: the only value is skip",
    );
    expect(r.tenant.reserved.length).toBe(reservedBefore);
    expect(fe.calls).toHaveLength(0);
    r.tenant.role = "admin";
    const got = await as(OWNER, ["githost.hooks=skip"]);
    expect(got).toContain('"ok":true');
    expect(got).toContain(
      "hooks skipped for refs/heads/topic: -o githost.hooks=skip by an admin",
    );
    expect(calls).toHaveLength(0);
    const runs = await sql(r.repoId, (s) =>
      PushHooksSql.selectRuns(s, 10, null, true),
    );
    expect(runs[0]?.outcome).toBe("skipped");
  });

  it("takes a writer's change to the hooks as any file's, and lets a writer's .githost/-only push repair a registration that doesn't load", async () => {
    const r = await registered();
    const { leaf } = fakeLeaf({ register: { hooks: [HOOK] }, push: () => [] });
    // The mod unchanged, .githost/config edited.
    const fe = fakeEngine((h) =>
      stored(h, {
        paths: [{ ref: MAIN, paths: [".githost/config"] }],
        hooks: {
          githost: {
            ref: MAIN,
            tree: TREE,
            outside: false,
            mods: [{ name: "triage.ts", oid: REGISTER }],
            config: { keys: { transcripts: "off" } },
          },
        },
      }),
    );
    const writer = JSON.stringify(
      await push(
        await pushClaim(OTHER),
        r.name,
        [{ ref: MAIN, old: A, new: B }],
        fe.engine,
        false,
        [],
        2048,
        leaf,
      ),
    );
    expect(writer).toContain('"ok":true');
    expect(
      (await sql(r.repoId, (s) => PushHooksSql.selectMods(s))).map((m) => [
        m.file,
        m.bundle,
      ]),
    ).toEqual([["triage.ts", REGISTER]]);
    // A registration stored broken (two hooks of one name) refuses every judged update ...
    await sql(r.repoId, (s) =>
      s.exec(
        "UPDATE push_hook_mods SET hooks = ?",
        JSON.stringify([
          { ...HOOK, name: "triage/no-secrets" },
          { ...HOOK, name: "triage/no-secrets" },
        ]),
      ),
    );
    const topic = JSON.stringify(
      await push(
        await pushClaim(OTHER),
        r.name,
        [{ ref: "refs/heads/topic", old: ZERO_OID, new: B }],
        fakeEngine((h) => stored(h)).engine,
        false,
        [],
        2048,
        leaf,
      ),
    );
    expect(topic).toContain(
      "a registered mod is invalid (triage.ts: two hooks are named triage/no-secrets)",
    );
    // ... but a push that changes only .githost/ on main, which fixes it: the same writer's.
    const fixed = JSON.stringify(
      await push(
        await pushClaim(OTHER),
        r.name,
        [{ ref: MAIN, old: B, new: C }],
        fakeEngine((h) =>
          stored(h, {
            hooks: {
              githost: {
                ref: MAIN,
                tree: TREE,
                outside: false,
                mods: [{ name: "triage.ts", oid: B, source: "export {}" }],
              },
            },
          }),
        ).engine,
        false,
        [],
        2048,
        leaf,
      ),
    );
    expect(fixed).toContain('"ok":true');
    expect(fixed).toContain("a push that changes only .githost/");
    const mod = await sql(r.repoId, (s) =>
      PushHooksSql.selectMod(s, "triage.ts"),
    );
    expect(mod?.bundle).toBe(B);
  });

  it("asks for the push again when another push changed a mod while the engine held this one", async () => {
    const r = await registered();
    const { leaf } = fakeLeaf({
      push: () => [
        { ref: "refs/heads/topic", verdict: null, runs: [], logs: [] },
      ],
    });
    const fe = fakeEngine(async (h) => {
      await sql(r.repoId, (s) =>
        s.exec("UPDATE push_hook_mods SET bundle = ?", TREE),
      );
      return stored(h, {
        hooks: {
          refs: [
            {
              ref: "refs/heads/topic",
              changes: [{ path: "a", status: "A", m: [0] }],
            },
          ],
        },
      });
    });
    const got = JSON.stringify(
      await push(
        await pushClaim(OTHER),
        r.name,
        [{ ref: "refs/heads/topic", old: ZERO_OID, new: B }],
        fe.engine,
        false,
        [],
        2048,
        leaf,
      ),
    );
    expect(got).toContain("push hooks changed during this push; push again");
    const ref = await sql(r.repoId, (s) =>
      RefsSql.select(s, "refs/heads/topic"),
    );
    expect(ref).toBeUndefined();
  });

  it("refuses a new mod past the day's registrations, without loading it", async () => {
    const r = await repository("private");
    r.tenant.role = "admin";
    await sql(r.repoId, (s) => {
      PushHooksSql.countRegistering(s, 100, Date.now());
    });
    const { leaf, calls } = fakeLeaf({ register: { hooks: [HOOK] } });
    const got = JSON.stringify(
      await push(
        await pushClaim(OWNER),
        r.name,
        [{ ref: MAIN, old: ZERO_OID, new: A }],
        fakeEngine((h) => registering(h)).engine,
        false,
        [],
        2048,
        leaf,
      ),
    );
    expect(got).toContain(
      "registered 100 new or changed mods today, and 100 is the most a day",
    );
    expect(calls).toHaveLength(0);
  });
});

describe("a push's hooks", () => {
  const MAIN = "refs/heads/main";
  const PUSHED = {
    name: "tell",
    event: "push",
    ref: [MAIN],
    paths: null,
    content: false,
    partial: false,
    catches: false,
    work: false,
    from: null,
  };

  it("runs a ref's `push` hooks off the write: notices to readers only, a comment it can't make recorded, each hook once", async () => {
    const r = await repository("private");
    r.tenant.role = "admin";
    const reacted: SandboxEventInput[] = [];
    const leaf: HooksService = {
      fetch: async (url, init) => {
        const path = new URL(url).pathname;
        const body = JSON.parse(init.body) as {
          input?: SandboxEventInput;
        };
        if (path === "/event" && body.input !== undefined)
          reacted.push(body.input);
        const result =
          path === "/register"
            ? { hooks: [PUSHED] }
            : path === "/event"
              ? {
                  runs: [
                    {
                      hook: "tell",
                      outcome: "pass",
                      ms: 4,
                      effects: [
                        {
                          kind: "notify",
                          to: ["other", "stranger", "acme"],
                          text: "main moved",
                          key: "k",
                        },
                        { kind: "comment", on: { issue: 99 }, body: "hello" },
                      ],
                    },
                  ],
                  logs: [],
                }
              : [];
        return {
          ok: true,
          status: 200,
          json: async () =>
            path === "/register"
              ? [{ ran: true, result, ms: 7 }]
              : { ran: true, result, ms: 7 },
        };
      },
    };
    const { engine } = fakeEngine((h) =>
      stored(h, {
        hooks: {
          githost: {
            ref: MAIN,
            tree: "f".repeat(40),
            outside: false,
            mods: [
              {
                name: "triage.ts",
                oid: "e".repeat(40),
                source: "export default (h: unknown) => h;",
              },
            ],
          },
        },
      }),
    );
    const delivered: { dest: string; delivery: Inbox.Delivery }[] = [];
    await runInDurableObject(domain(r.repoId), (instance: RepoDomain) => {
      const ports = instance.portsOf(reads(env.directory));
      instance.ports = {
        ...ports,
        hooks: leaf,
        // Who wrote the mod: the commit that landed it, which its pusher pushed.
        engine: {
          ...ports.engine,
          code: async <T>(
            ...asked: Parameters<Engine.Port["code"]>
          ): Promise<Engine.Answer<T>> =>
            asked[1] === "history"
              ? { ok: true, value: { commits: [{ oid: A }], next: null } as T }
              : // What a push's webhook body reads: the commits it brought.
                ["log", "commit", "compare"].includes(asked[1])
                ? { ok: false, status: 404, message: "not here" }
                : ports.engine.code<T>(...asked),
        },
        directory: {
          ...ports.directory,
          authors: async () => new Map(),
          logins: async () => new Map([[OWNER_ID, "acme"]]),
          ids: async (logins) =>
            new Map<string, number>(
              [...logins].flatMap((l): [string, number][] =>
                l === "other"
                  ? [["other", OTHER_ID]]
                  : l === "stranger"
                    ? [["stranger", 9999]]
                    : [],
              ),
            ),
        },
        webhooks: {
          ...ports.webhooks,
          names: async () => ({
            people: new Map([
              [OWNER_ID, { id: OWNER_ID, login: "acme", type: "User" }],
            ]),
            forks: new Map(),
          }),
        },
        tenant: {
          ...ports.tenant,
          roles: async (_t, q) => ({
            roles: q.accounts
              .filter((a) => a === OTHER_ID)
              .map((accountId) => ({
                repoId: r.repoId,
                accountId,
                role: "read" as const,
              })),
          }),
        },
        inbox: {
          deliver: async (a, b) => {
            for (const { applied } of StreamOps.parse(b).events)
              if (applied?.kind === "delivery")
                delivered.push({
                  dest: String(a),
                  delivery: applied.delivery,
                });
            return { acked: b.events.at(-1)?.seq ?? 0, refused: [] };
          },
        },
      }; // The context, built at construction, carries the ports it was built with: build it again.
      instance.context = undefined;
    });
    const got = JSON.stringify(
      await push(
        await pushClaim(OWNER),
        r.name,
        [{ ref: MAIN, old: ZERO_OID, new: A }],
        engine,
        false,
        [],
        2048,
        leaf,
      ),
    );
    expect(got).toContain('"ok":true');
    await drain(r.repoId);
    // The push that brings a hook is the first it hears, as a workflow's is.
    expect(reacted.map((x) => x.payload["after"])).toEqual([A]);
    delivered.length = 0;
    const next = fakeEngine((h) => stored(h));
    expect(
      JSON.stringify(
        await push(
          await pushClaim(OWNER),
          r.name,
          [{ ref: MAIN, old: A, new: B }],
          next.engine,
          false,
          [],
          2048,
          leaf,
        ),
      ),
    ).toContain('"ok":true');
    await drain(r.repoId);
    expect(reacted.slice(1)).toEqual([
      expect.objectContaining({
        event: "push",
        key: MAIN,
        payload: expect.objectContaining({
          ref: MAIN,
          before: A,
          after: B,
          sender: expect.objectContaining({ login: "acme" }) as unknown,
          pulls: [],
        }) as unknown,
        hooks: [0],
      }),
    ]);
    // Only `other` reads the repository; the pusher is never told of their own push.
    expect(
      delivered.map((d) => [
        d.delivery.subject.type,
        d.delivery.subject.id,
        d.delivery.reason,
      ]),
    ).toEqual([["Hook", "triage/tell|k", "hook"]]);
    const after = await sql(r.repoId, (s) =>
      PushHooksSql.selectRuns(s, 10, null, true),
    );
    expect(after.map((x) => [x.hook, x.event, x.outcome, x.new])).toEqual([
      ["triage/tell", "push", "threw", B],
      ["triage/tell", "push", "threw", A],
    ]);
    expect(after[0]?.message).toContain("#99");
    // Again (a retry of the same event): the hook already heard it, so it doesn't run.
    await sql(r.repoId, (s) =>
      QueueSql.enqueue(
        s,
        {
          type: "pushhooks/event",
          seq: s
            .exec<{ seq: number }>(
              "SELECT max(seq) AS seq FROM repo_events WHERE type = 'refs.pushed'",
            )
            .one().seq,
          event: "push",
          action: null,
          standing: "writer",
          attempt: 1,
        },
        { priority: 0, scheduled: 0 },
      ),
    );
    await drain(r.repoId);
    expect(reacted).toHaveLength(2);
  });
});

describe("a stopped agent's push", () => {
  const HELPER_ID = 2 ** 40 + 5;
  const helper: Principal = {
    kind: "agent",
    id: HELPER_ID,
    login: "helper",
    owner: OWNER_ID,
    chain: [OWNER_ID],
    token: null,
    credential: { kind: "session" },
    session: "sess-1",
    grantVersion: 2,
  };
  const stopped: Principal = {
    ...helper,
    stopped: { at: 1_700_000_000_000, by: "mona" },
  };
  const SAVED = "refs/heads/ended/helper/20261215T2315Z";
  /** What the write queued that would set something off: a workflow, a `push` hook, a webhook. */
  const started = (repoId: number): Promise<string[]> =>
    sql(repoId, (q) =>
      waitingIn(q)
        .map((m) => m.type)
        .filter((type) =>
          ["ci/dispatch", "pushhooks/event", "webhooks/fanout"].includes(type),
        )
        .sort(),
    );
  const registered = async (): Promise<
    Awaited<ReturnType<typeof repository>>
  > => {
    const r = await repository("private");
    await sql(r.repoId, (q) =>
      PushHooksSql.writeMods(
        q,
        {
          ref: "refs/heads/main",
          mods: [
            {
              file: "triage.ts",
              bundle: "e".repeat(40),
              permissions: null,
              hooks: [
                {
                  name: "triage/tell",
                  event: "push",
                  ref: null,
                  paths: null,
                  content: false,
                  partial: false,
                  work: false,
                  catches: false,
                  from: null,
                },
              ],
              code: "export default 1;",
            },
          ],
        },
        {
          act: actOf(OWNER_ID, null, { login: "acme" }),
          ref: "refs/heads/main",
          old: "0".repeat(40),
          new: "a".repeat(40),
          pull: null,
        },
        Date.now(),
      ),
    );
    // And a webhook that hears every push and every branch made.
    await sql(r.repoId, (q) =>
      WebhooksSql.insert(
        q,
        {
          active: true,
          events: ["push", "create"],
          url: "https://hooks.example/acme",
          contentType: "json",
          insecureSsl: false,
          sealedSecret: null,
        },
        Date.now(),
      ),
    );
    return r;
  };

  it("saves its work, and adds to it, under a rule whose checks hold every new branch: none could run there (githost#1048)", async () => {
    const r = await repository("private");
    const { engine } = fakeEngine((h) => stored(h));
    const to = async (ref: string, old: string, next: string) =>
      push(await pushClaim(helper), r.name, [{ ref, old, new: next }], engine);
    await sql(r.repoId, (q) =>
      Rules.put(
        q,
        "**",
        {
          ...Protection.MIGRATED,
          reviews: null,
          blockCreations: false,
          checks: { strict: false, contexts: ["test"], runner: [] },
          checksOnCreate: true,
        },
        null,
        1,
      ),
    );
    const topic = "refs/heads/topic";
    expect(await to(topic, ZERO_OID, A)).toMatchObject({
      report: {
        refs: [
          {
            ref: topic,
            error: 'protected: required status check "test" is expected',
          },
        ],
      },
    });
    const saved = { report: { refs: [{ ref: SAVED, ok: true }] } };
    expect(await to(SAVED, ZERO_OID, A)).toMatchObject(saved);
    expect(await to(SAVED, A, B)).toMatchObject(saved);
  });

  /** Rules that each turn away some write to a branch they cover, by what they ask. */
  const REFUSING = [
    ["new branches refused", { blockCreations: true }],
    ["a locked branch", { lock: true }],
    ["changes by pull request", { reviews: Protection.MIGRATED.reviews }],
    ["no merge commits", { linearHistory: true }],
  ] as const;
  /** Takes a save and what's added to it, each a merge commit's, and says how each push went. */
  const savedUnder = async (
    pattern: string,
    asks: Partial<Protection.Rule>,
    { admin = false, addedAfter = 0 } = {},
  ): Promise<{ made: unknown; added: unknown; forced: unknown }> => {
    const r = await repository("private", [["refs/heads/main", C]]);
    await sql(r.repoId, (q) =>
      Rules.put(
        q,
        pattern,
        {
          ...Protection.MIGRATED,
          reviews: null,
          blockCreations: false,
          enforceAdmins: true,
          ...asks,
        },
        null,
        1,
      ),
    );
    if (admin) r.tenant.role = "admin";
    const send = async (old: string, next: string, forced = false) => {
      const { engine } = fakeEngine((h) =>
        stored(h, {
          protected: h.commands
            .filter((c) => c.old !== ZERO_OID)
            .map((c) => ({ ref: c.ref, forced, merges: true })),
        }),
      );
      return await push(
        await pushClaim(helper),
        r.name,
        [{ ref: SAVED, old, new: next }],
        engine,
      );
    };
    const made = await send(ZERO_OID, A);
    // As if the save had been made that long ago.
    await sql(r.repoId, (q) =>
      q.exec("UPDATE ref_log SET at = at - ? WHERE ref = ?", addedAfter, SAVED),
    );
    return {
      made,
      added: await send(A, B),
      forced: await send(B, C, true),
    };
  };
  const TAKEN = { report: { refs: [{ ref: SAVED, ok: true }] } };

  it.each(REFUSING)(
    "saves its work, and adds to it, under a rule on every branch: %s (githost#1051)",
    async (_, asks) => {
      for (const admin of [false, true]) {
        const got = await savedUnder("**", asks, { admin });
        expect(got.made, String(admin)).toMatchObject(TAKEN);
        expect(got.added, String(admin)).toMatchObject(TAKEN);
        // More than adding to it isn't saving: the rule holds an administrator's agent there as anywhere.
        expect(got.forced, String(admin)).not.toMatchObject(TAKEN);
      }
    },
  );

  it.each(REFUSING.slice(1, 3))(
    "never lets an administrator's agent rewrite its save past a rule that allows force pushes: %s (githost#1051)",
    async (_, asks) => {
      const got = await savedUnder(
        "**",
        { ...asks, forcePushes: true },
        { admin: true },
      );
      expect(got.added).toMatchObject(TAKEN);
      expect(got.forced).not.toMatchObject(TAKEN);
    },
  );

  it("holds an administrator's agent to a locked branch once its save is over a day old (githost#1051)", async () => {
    const after = async (hours: number) =>
      await savedUnder(
        "**",
        { lock: true },
        { admin: true, addedAfter: hours * 3_600_000 },
      );
    expect((await after(23)).added).toMatchObject(TAKEN);
    expect((await after(25)).added).not.toMatchObject(TAKEN);
  });

  it("is held by a rule written for saved work by name (githost#1051)", async () => {
    const none = await savedUnder("ended/**", { blockCreations: true });
    expect(none.made).not.toMatchObject(TAKEN);
    const once = await savedUnder("ended/**", {
      reviews: Protection.MIGRATED.reviews,
    });
    expect(once.made).toMatchObject(TAKEN);
    expect(once.added).not.toMatchObject(TAKEN);
  });

  it("saves its work to its own ended/ branch, kept in the log, and that sets off no workflow, push hook or webhook", async () => {
    const r = await registered();
    const { engine } = fakeEngine((h) => stored(h));
    const logged = vi.spyOn(console, "log");
    expect(
      await push(
        await pushClaim(stopped),
        r.name,
        [{ ref: SAVED, old: ZERO_OID, new: A }],
        engine,
      ),
    ).toEqual({ report: { unpack: "ok", refs: [{ ref: SAVED, ok: true }] } });
    expect(await sql(r.repoId, (q) => RefsSql.select(q, SAVED))).toBeDefined();
    expect(await started(r.repoId)).toEqual([]);
    // The save is audited on its own line: what, where, and under whose stop.
    const audit = logged.mock.calls
      .map(([line]: unknown[]) => line)
      .filter(
        (line): line is string =>
          typeof line === "string" && line.includes('"stopped-save"'),
      )
      .map((line): unknown => JSON.parse(line));
    logged.mockRestore();
    expect(audit).toEqual([
      expect.objectContaining({
        event: "stopped-save",
        repoId: r.repoId,
        ref: SAVED,
        commit: A,
        login: "helper",
        stoppedBy: "mona",
        stoppedAt: 1_700_000_000_000,
      }),
    ]);
    // The push is in the repository's log (and so its feed), as any push is.
    expect(
      await sql(r.repoId, (q) =>
        q
          .exec<{ id: string }>(
            "SELECT subject_id AS id FROM repo_events WHERE type = 'refs.pushed'",
          )
          .toArray()
          .map((e) => e.id),
      ),
    ).toEqual([SAVED]);
  });

  it("lists a public repository's save in a hidden pack, which stops no clone's stream and which no later push is told of or built on (githost#776)", async () => {
    const r = await repository("public", [["refs/heads/main", "c".repeat(40)]]);
    const seen: EngineReceiveHead[] = [];
    const { engine } = fakeEngine((h) => {
      seen.push(h);
      return stored(h);
    });
    const listed = (): Promise<
      { hidden: boolean; stray: readonly string[] | undefined }[]
    > =>
      sql(r.repoId, (q) =>
        PacksSql.select(q).map(({ hidden, stray }) => ({ hidden, stray })),
      );
    const streamed = (): Promise<string | undefined> =>
      sql(r.repoId, (q) => cloneDeclined(PacksSql.select(q)));
    const send = async (
      who: Principal,
      refs: readonly (readonly [string, string])[],
    ): Promise<unknown> =>
      push(
        await pushClaim(who),
        r.name,
        refs.map(([ref, oid]) => ({ ref, old: ZERO_OID, new: oid })),
        engine,
      );
    await send(OWNER, [["refs/heads/one", "1".repeat(40)]]);
    await send(stopped, [[SAVED, A]]);
    expect(await listed()).toEqual([
      { hidden: false, stray: undefined },
      { hidden: true, stray: undefined },
    ]);
    expect(await streamed()).toBeUndefined();
    // Git leaves out of a push what it's told is here, and the check doesn't look in the save's pack.
    expect(
      await sql(r.repoId, (q) =>
        RefsSql.selectForPush(q, true).map((x) => x.name),
      ),
    ).toEqual(["refs/heads/main", "refs/heads/one"]);
    await send(OWNER, [["refs/heads/two", "2".repeat(40)]]);
    expect(seen.map((h) => h.scope.keys.length)).toEqual([0, 1, 1]);
    expect(await streamed()).toBeUndefined();
    // Pushed with a branch, the one pack holds both: read by id, but never streamed.
    await send(helper, [
      ["refs/heads/ended/helper/20261215T2316Z", B],
      ["refs/heads/three", "3".repeat(40)],
    ]);
    expect((await listed()).at(-1)).toEqual({
      hidden: false,
      stray: [PacksSql.SAVED_MARK],
    });
    expect(await streamed()).toMatch(/1 packs are marked .*may-hold-saved/);
    expect(
      await sql(r.repoId, (q) => PacksSql.selectReadable(q).fresh.length),
    ).toBe(4);
    // Once a ref may reach into the save's pack, git sends none of what it holds: the check looks there too, last.
    await sql(r.repoId, (q) => {
      ReclaimOps.noteHidden(q, { kept: false, moved: true }, Date.now());
    });
    await send(OWNER, [["refs/heads/on-it", "4".repeat(40)]]);
    const hidden = await sql(r.repoId, (q) =>
      PacksSql.select(q).flatMap((p) => (p.hidden ? [p.key] : [])),
    );
    const keys = seen.at(-1)?.scope.keys ?? [];
    expect(keys.length).toBe(4);
    expect(keys.slice(-1)).toEqual(hidden);
    // And what it may read by id is what it was.
    expect(
      await sql(r.repoId, (q) => PacksSql.selectReadable(q).fresh),
    ).toEqual(expect.arrayContaining(hidden));
  });

  it("lists a private repository's save as any push, and marks what each reader's clone may lack or mayn't have as it's made public and private again (githost#776)", async () => {
    const r = await repository("private", [
      ["refs/heads/main", "c".repeat(40)],
    ]);
    r.tenant.role = "admin";
    const { engine } = fakeEngine((h) => stored(h));
    const save = async (ref: string, oid: string): Promise<void> => {
      await push(
        await pushClaim(stopped),
        r.name,
        [{ ref, old: ZERO_OID, new: oid }],
        engine,
      );
    };
    const listed = (): Promise<
      { hidden: boolean; stray: readonly string[] | undefined }[]
    > =>
      sql(r.repoId, (q) =>
        PacksSql.select(q).map(({ hidden, stray }) => ({ hidden, stray })),
      );
    const become = async (visibility: Repo.Visibility): Promise<void> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: OWNER,
      });
      const res = await domain(r.repoId).fetch("https://repo/", {
        method: "PATCH",
        headers: {
          authorization: "Bearer " + seal,
          "content-type": "application/json",
        },
        body: JSON.stringify({ visibility }),
      });
      expect(res.status, await res.text()).toBe(200);
    };
    await save(SAVED, A);
    expect(await listed()).toEqual([{ hidden: false, stray: undefined }]);
    await become("public");
    expect(await listed()).toEqual([
      { hidden: false, stray: [PacksSql.SAVED_MARK] },
    ]);
    await save("refs/heads/ended/helper/20261215T2316Z", B);
    expect((await listed()).at(-1)).toEqual({ hidden: true, stray: undefined });
    await become("private");
    expect((await listed()).at(-1)).toEqual({
      hidden: true,
      stray: [PacksSql.MOVED_TIP],
    });
  });

  it("takes a codespace's keep to its own ended/ refs, a workflow edit with it, and that starts no run, push hook or webhook", async () => {
    const r = await registered();
    // Its person's access to the repository ended: that's why it's kept.
    r.tenant.role = null;
    const KEPT = "refs/heads/ended/mona/harbor-3/20261221T000000Z";
    const OTHER = KEPT + "-shop2";
    // Each commit kept changes a workflow, which on any other branch would start a run.
    const { engine } = fakeEngine((h) =>
      stored(h, {
        paths_outside: h.commands.map(({ ref }) => ({
          ref,
          outside: [".github/workflows/deploy.yml"],
          count: 1,
        })),
      }),
    );
    const keep: Principal = {
      ...user(OTHER_ID, "mona"),
      token: {
        id: "keep:k-1",
        scopes: { contents: "write" },
        repos: [r.repoId],
        refs: [KEPT, KEPT + "-*"],
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
      credential: { kind: "keep", codespace: "cs-1", repo: r.repoId },
    };
    expect(
      await push(
        await pushClaim(keep),
        r.name,
        [
          { ref: KEPT, old: ZERO_OID, new: A },
          { ref: OTHER, old: ZERO_OID, new: B },
        ],
        engine,
      ),
    ).toEqual({
      report: {
        unpack: "ok",
        refs: [
          { ref: KEPT, ok: true },
          { ref: OTHER, ok: true },
        ],
      },
    });
    expect(await sql(r.repoId, (q) => RefsSql.select(q, KEPT))).toBeDefined();
    expect(await started(r.repoId)).toEqual([]);
    // What's too big for one push goes on in the next (githost#904), on its own branches alone.
    for (const [ref, old] of [
      [KEPT, A],
      [OTHER, B],
    ] as const)
      expect(
        await push(
          await pushClaim(keep),
          r.name,
          [{ ref, old, new: C }],
          engine,
        ),
      ).toMatchObject({ report: { refs: [{ ref, ok: true }] } });
    await push(
      await pushClaim(stopped),
      r.name,
      [{ ref: SAVED, old: ZERO_OID, new: A }],
      engine,
    );
    for (const [ref, next] of [
      [SAVED, B],
      [KEPT, ZERO_OID],
    ] as const)
      expect(
        await push(
          await pushClaim(keep),
          r.name,
          [{ ref, old: ref === KEPT ? C : A, new: next }],
          engine,
        ),
        ref,
      ).toMatchObject({
        report: { refs: [{ ref, error: expect.any(String) as unknown }] },
      });
    // Nothing but its own: not another ended/ ref, nor a branch.
    for (const ref of [
      "refs/heads/ended/mona/other/20261221T000000Z",
      "refs/heads/main",
    ])
      expect(
        await push(
          await pushClaim(keep),
          r.name,
          [{ ref, old: ZERO_OID, new: C }],
          engine,
        ),
        ref,
      ).toMatchObject({
        report: { refs: [{ ref, error: expect.any(String) as unknown }] },
      });
    expect(await started(r.repoId)).toEqual([]);
  });

  /** A push that moves SAVED, and what's there afterward. */
  const adding = (
    r: { readonly repoId: number; readonly name: string },
    engine: EnginePort,
  ) => ({
    move: async (
      who: Principal,
      old: string,
      next: string,
      ref = SAVED,
    ): Promise<unknown> =>
      push(await pushClaim(who), r.name, [{ ref, old, new: next }], engine),
    tip: async (ref = SAVED): Promise<string | undefined> =>
      sql(r.repoId, (q) => RefsSql.select(q, ref)?.oid),
  });
  const refusedWith = (words: string, ref = SAVED): object => ({
    report: {
      refs: [{ ref, error: expect.stringContaining(words) as unknown }],
    },
  });

  it("takes a save too big for one push in several, each on the last, and never deletes it (githost#904)", async () => {
    const r = await registered();
    const { engine } = fakeEngine((h) => stored(h));
    const { move, tip } = adding(r, engine);
    await move(stopped, ZERO_OID, A);
    for (const [who, old, next] of [
      [stopped, A, B],
      [helper, B, C],
    ] as const)
      expect(await move(who, old, next)).toMatchObject({
        report: { unpack: "ok", refs: [{ ref: SAVED, ok: true }] },
      });
    expect(await started(r.repoId)).toEqual([]);
    for (const who of [stopped, helper])
      expect(await move(who, C, ZERO_OID)).toMatchObject(
        refusedWith("never deleted"),
      );
    // Another agent's, whoever they are.
    expect(
      await move({ ...stopped, login: "other-helper" }, C, A),
    ).toMatchObject(refusedWith("agent's own ended work"));
    expect(await tip()).toBe(C);
  });

  it("adds to saved work only what builds on it: a forced push, or one the engine couldn't say of, is refused", async () => {
    const r = await registered();
    let forced: boolean | undefined = true;
    const { engine } = fakeEngine((h) =>
      stored(h, {
        protected: h.commands.flatMap((c) =>
          c.old === ZERO_OID || forced === undefined
            ? []
            : [{ ref: c.ref, forced, merges: false }],
        ),
      }),
    );
    const { move, tip } = adding(r, engine);
    await move(stopped, ZERO_OID, A);
    expect(await move(stopped, A, B)).toMatchObject(
      refusedWith("kept as it was"),
    );
    forced = undefined;
    expect(await move(stopped, A, B)).toMatchObject(
      refusedWith("kept as it was"),
    );
    expect(await tip()).toBe(A);
  });

  it("adds nothing to saved work once a pull request was opened from it, here or from a fork, open or closed", async () => {
    const r = await repository("private", [
      ["refs/heads/main", "c".repeat(40)],
    ]);
    const { engine } = fakeEngine((h) =>
      stored(h, {
        tips: h.commands.map((c) => ({
          oid: c.new,
          kind: "commit",
          peeled: null,
          subject: "Add the thing",
        })),
      }),
    );
    const { move, tip } = adding(r, engine);
    await move(stopped, ZERO_OID, A);
    const branch = SAVED.slice("refs/heads/".length);
    await sql(r.repoId, (q) => {
      ForksSql.trackOutgoing(q, branch, 77);
    });
    expect(await move(stopped, A, B)).toMatchObject(
      refusedWith("pull request"),
    );
    // Its base has no open one now, which a fork finds out only as an administrator moves the branch.
    await sql(r.repoId, (q) => {
      ForksSql.dropOutgoing(q, branch, 77);
      q.exec(
        "INSERT INTO ref_log (ref, old, new, agent_id, agent_owner_id, act, at) " +
          "SELECT ref, new, new, ?, NULL, act, at FROM ref_log WHERE ref = ?",
        OWNER_ID,
        SAVED,
      );
    });
    expect(await move(stopped, A, B)).toMatchObject(
      refusedWith("pull request"),
    );
    expect(await tip()).toBe(A);

    const other = SAVED.replace(/\d{6}Z$/, "235959Z");
    await move(stopped, ZERO_OID, A, other);
    await push(
      await pushClaim(OWNER),
      r.name,
      [{ ref: "refs/for/main", old: ZERO_OID, new: "d".repeat(40) }],
      engine,
    );
    await sql(r.repoId, (q) => {
      q.exec(
        "UPDATE pulls SET head_ref = ?",
        other.slice("refs/heads/".length),
      );
      expect(q.exec("SELECT 1 FROM pulls").toArray()).toHaveLength(1);
    });
    for (const state of ["open", "closed"]) {
      await sql(r.repoId, (q) => {
        q.exec("UPDATE issues SET state = ?", state);
      });
      expect(await move(stopped, A, B, other), state).toMatchObject(
        refusedWith("pull request", other),
      );
    }
    expect(await tip(other)).toBe(A);
  });

  it("adds nothing to saved work a day after its branch was made, whatever its name says", async () => {
    const r = await registered();
    const { engine } = fakeEngine((h) => stored(h));
    const { move, tip } = adding(r, engine);
    await move(stopped, ZERO_OID, A);
    const back = (ms: number): Promise<void> =>
      sql(r.repoId, (q) => {
        q.exec("UPDATE ref_log SET at = at - ? WHERE ref = ?", ms, SAVED);
      });
    await back(23 * 3_600_000);
    expect(await move(stopped, A, B)).toMatchObject({
      report: { refs: [{ ref: SAVED, ok: true }] },
    });
    await back(2 * 3_600_000);
    expect(await move(stopped, B, C)).toMatchObject(refusedWith("for a day"));
    expect(await tip()).toBe(B);
  });

  it("checks what a public repository's save adds against the hidden packs it's in, and hides it too", async () => {
    const r = await repository("public", [["refs/heads/main", "c".repeat(40)]]);
    const { engine, calls } = fakeEngine((h) => stored(h));
    const { move } = adding(r, engine);
    await move(stopped, ZERO_OID, A);
    const [first] = await sql(r.repoId, (q) =>
      PacksSql.select(q).flatMap((p) => (p.hidden ? [p.key] : [])),
    );
    expect(first).toBeDefined();
    await move(stopped, A, B);
    expect(calls.at(-1)?.head.scope.keys).toContain(first);
    expect(
      await sql(r.repoId, (q) =>
        PacksSql.select(q)
          .slice(-2)
          .map((p) => ({ hidden: p.hidden, stray: p.stray })),
      ),
    ).toEqual([
      { hidden: true, stray: undefined },
      { hidden: true, stray: undefined },
    ]);
  });

  it("adds nothing to work saved before its repository went back to an earlier moment", async () => {
    const r = await registered();
    const { engine } = fakeEngine((h) => stored(h));
    const { move, tip } = adding(r, engine);
    await move(stopped, ZERO_OID, A);
    // As pitr-ops.ts startOver leaves it. What was opened from the branch since went with its log.
    await sql(r.repoId, (q) => {
      q.exec("UPDATE repo SET epoch_base = ? - generation", Date.now() + 1);
    });
    expect(await move(stopped, A, B)).toMatchObject(
      refusedWith("kept as it was"),
    );
    expect(await tip()).toBe(A);
  });

  /** What each push went past, as the audit log has it. */
  const skippedIn = (repoId: number): Promise<unknown[]> =>
    sql(repoId, (q) =>
      q
        .exec<{ skipped: string }>(
          "SELECT json_extract(entry, '$.after.skipped') AS skipped FROM audit_log " +
            "WHERE json_extract(entry, '$.what') = 'bypass' ORDER BY seq",
        )
        .toArray()
        .map((e): unknown => JSON.parse(e.skipped)),
    );

  it("logs no bypass as an administrator's agent adds to its own save, unless a rule there asks for a pull request", async () => {
    const r = await registered();
    r.tenant.role = "admin";
    const { engine } = fakeEngine((h) => stored(h));
    const { move } = adding(r, engine);
    await move(helper, ZERO_OID, A);
    const added = await move(helper, A, B);
    expect(added).toMatchObject({
      report: { refs: [{ ref: SAVED, ok: true }] },
    });
    expect(JSON.stringify(added)).not.toContain("Bypassed");
    expect(await skippedIn(r.repoId)).toEqual([]);
    await sql(r.repoId, (q) => {
      Rules.put(
        q,
        "refs/heads/ended/**",
        { ...Protection.MIGRATED, enforceAdmins: false, blockCreations: false },
        OWNER_ID,
        1,
      );
    });
    expect(await move(helper, B, C)).toMatchObject({
      report: { refs: [{ ref: SAVED, ok: true }] },
    });
    expect(await skippedIn(r.repoId)).toEqual([["pull_request"]]);
  });

  it("logs each push an administrator makes to somebody else's saved work", async () => {
    const r = await registered();
    const { engine } = fakeEngine((h) => stored(h));
    const { move } = adding(r, engine);
    await move(stopped, ZERO_OID, A);
    r.tenant.role = "admin";
    for (const [old, next] of [
      [A, B],
      [B, C],
    ] as const)
      expect(await move(OWNER, old, next)).toMatchObject({
        report: { refs: [{ ref: SAVED, ok: true }] },
      });
    expect(await skippedIn(r.repoId)).toEqual([["ended_work"], ["ended_work"]]);
  });

  it("is an administrator's to force or delete, and the audit log names it ended_work", async () => {
    const r = await registered();
    const { engine } = fakeEngine((h) =>
      stored(h, {
        protected: h.commands.flatMap((c) =>
          c.old === ZERO_OID || c.new === ZERO_OID
            ? []
            : [{ ref: c.ref, forced: true, merges: false }],
        ),
      }),
    );
    await push(
      await pushClaim(stopped),
      r.name,
      [{ ref: SAVED, old: ZERO_OID, new: A }],
      engine,
    );
    r.tenant.role = "admin";
    // The pusher is told what it went past, as GitHub's push says a bypass.
    expect(
      await push(
        await pushClaim(helper),
        r.name,
        [{ ref: SAVED, old: A, new: B }],
        engine,
      ),
    ).toMatchObject({
      report: {
        refs: [{ ref: SAVED, ok: true }],
        messages: [
          "Bypassed rule violations for " + SAVED + ":",
          "",
          "- Ended work is moved only by an administrator.",
          "",
        ],
      },
    });
    expect(
      await push(
        await pushClaim(helper),
        r.name,
        [{ ref: SAVED, old: B, new: ZERO_OID }],
        engine,
      ),
    ).toMatchObject({ report: { refs: [{ ref: SAVED, ok: true }] } });
    expect(
      await sql(r.repoId, (q) => RefsSql.select(q, SAVED)),
    ).toBeUndefined();
    expect(await skippedIn(r.repoId)).toEqual([["ended_work"], ["ended_work"]]);
  });

  it("pushes nowhere else, proposals included; running, it does, and that starts both", async () => {
    const r = await registered();
    const { engine, calls } = fakeEngine((h) => stored(h));
    for (const ref of [
      "refs/heads/topic",
      "refs/for/main",
      "refs/tags/v1",
      "refs/heads/ended/other/20261215T2315Z",
    ])
      expect(
        await push(
          await pushClaim(stopped),
          r.name,
          [{ ref, old: ZERO_OID, new: A }],
          engine,
        ),
        ref,
      ).toMatchObject({
        report: {
          refs: [
            {
              ref,
              error: expect.stringContaining(
                ref.includes("ended/other/") ? "ended/" : "mona stopped you",
              ) as unknown,
            },
          ],
        },
      });
    // It may begin a push, but nothing of one that names such a ref is sent on, held or written.
    expect(calls).toEqual([]);
    expect(r.tenant.reserved).toEqual([]);
    expect(
      await sql(r.repoId, (q) =>
        q
          .exec<{ n: number }>(
            "SELECT (SELECT count(*) FROM refs) + (SELECT count(*) FROM packs) + " +
              "(SELECT count(*) FROM receives) + (SELECT count(*) FROM repo_events " +
              "WHERE type = 'refs.pushed') AS n",
          )
          .one(),
      ),
    ).toEqual({ n: 0 });
    expect(await started(r.repoId)).toEqual([]);
    expect(
      await push(
        await pushClaim(helper),
        r.name,
        [{ ref: "refs/heads/topic", old: ZERO_OID, new: A }],
        engine,
      ),
    ).toMatchObject({ report: { refs: [{ ok: true }] } });
    expect(await started(r.repoId)).toEqual([
      "ci/dispatch",
      "pushhooks/event",
      "webhooks/fanout",
    ]);
  });

  it("is refused at a route of its own: an issue, a comment, a merge", async () => {
    const r = await registered();
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: stopped,
    });
    for (const [method, path] of [
      ["POST", "/issues"],
      ["POST", "/issues/1/comments"],
      ["PUT", "/pulls/1/merge"],
      ["PATCH", "/"],
    ] as const) {
      const res = await domain(r.repoId).fetch("https://repo" + path, {
        method,
        headers: { Authorization: "Bearer " + seal },
        body: "{}",
      });
      expect(res.status, method + " " + path).toBe(403);
      expect(await res.json(), path).toMatchObject({ type: "agent-stopped" });
    }
  });
});

describe("updateRefusal", () => {
  const why = (...asked: Parameters<typeof updateRefusal>): string | null =>
    updateRefusal(...asked)?.error ?? null;
  const rule: Protection.Summary = {
    pattern: "refs/heads/main",
    exclude: [],
    pr: false,
    bypass: [],
    bypassTeams: [],
    enforceAdmins: false,
    lock: false,
    deletions: false,
    blockCreations: false,
    forcePushes: false,
    linearHistory: true,
    queue: false,
  };
  const facts = (forced: boolean, merges: boolean | null) => ({
    tips: new Map([[B, { oid: B, kind: "commit", peeled: null }]]),
    protect: new Map([
      ["refs/heads/main", { ref: "refs/heads/main", forced, merges }],
    ]),
    outside: new Map(),
    githost: null,
    changed: new Map(),
  });
  const none = () => ({ ok: false, why: "" }) as const;
  const update = { ref: "refs/heads/main", old: A, new: B };

  it("holds a push to every rule that covers its branch, naming each that refuses (githost#1047)", () => {
    const broad: Protection.Summary = { ...rule, pattern: "refs/heads/**" };
    const free = { ...broad, linearHistory: false, forcePushes: true };
    const asked = (
      rules: Protection.Summary[],
      forced: boolean,
      merges: boolean,
      isAdmin = false,
    ) => why(update, facts(forced, merges), rules, [], none, isAdmin);
    const mine = { ...rule, linearHistory: false, forcePushes: true };
    expect(asked([mine, free], true, true)).toBeNull();
    expect(asked([mine, broad], false, true)).toMatch(
      /merge commits are not allowed .*, by the rule for \*\*$/,
    );
    expect(asked([broad, rule], true, false)).toMatch(
      /by the rule for main; .*by the rule for \*\*$/,
    );
    // An admin past the one that doesn't hold admins is held by the one that does.
    const enforced = { ...broad, enforceAdmins: true };
    expect(asked([rule, broad], true, true, true)).toBeNull();
    expect(asked([rule, enforced], true, true, true)).toMatch(
      /^protected: force pushes[^;]*by the rule for \*\*$/,
    );
    const left = { ...broad, exclude: ["refs/heads/main"] };
    expect(asked([mine, left], true, true)).toBeNull();
  });

  it("holds a protected branch's force and linear-history rules, failing closed", () => {
    expect(why(update, facts(false, false), [rule], [], none)).toBeNull();
    expect(why(update, facts(true, false), [rule], [], none)).toContain(
      "force pushes are not allowed",
    );
    // An admin may force-push past a rule that doesn't enforce admins, as on GitHub; not where it does.
    expect(why(update, facts(true, false), [rule], [], none, true)).toBeNull();
    expect(
      why(
        update,
        facts(true, false),
        [{ ...rule, enforceAdmins: true }],
        [],
        none,
        true,
      ),
    ).toContain("force pushes are not allowed");
    expect(why(update, facts(false, true), [rule], [], none)).toContain(
      "merge commits are not allowed",
    );
    expect(why(update, facts(false, null), [rule], [], none)).toContain(
      "couldn't verify linear history",
    );
    expect(
      why(
        update,
        { ...facts(false, false), protect: new Map() },
        [rule],
        [],
        none,
      ),
    ).toContain("more updates than this host checks in one push");
  });
});

// --- Imports (src/imports): api's REST routes reach RepoService /imports with S(api, imports) ---

/** api's import claim on a principal's seal. */
async function importClaim(who: Principal, expMs?: number): Promise<string> {
  const seal = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: who,
  });
  return testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "imports", on: seal },
    ...(expMs === undefined ? {} : { expMs }),
  });
}

/** The engine's import, answering `answer` for each call, and its calls. */
function importEngine(answer: (req: ImportRequest) => ImportResult): {
  engine: EnginePort;
  calls: ImportRequest[];
} {
  const calls: ImportRequest[] = [];
  const unused = (): Promise<never> =>
    Promise.reject(new Error("not an import's call"));
  return {
    calls,
    engine: {
      domain: {
        follow: async () => "unknown" as const,
        uploadPack: unused,
        code: unused,
        receivePack: unused,
        importPack: async (_, req) => {
          calls.push(req);
          return answer(req);
        },
      },
      service: { concat: unused },
      reader: {
        follow: async () => "unknown" as const,
        uploadPack: () => Promise.reject(new Error("not a reader call")),
      },
    },
  };
}

/** A bundle's import the engine stored: its refs, each at a commit. */
function bundled(
  req: ImportRequest,
  refs: readonly { ref: string; oid: string }[],
  more: Partial<ImportResult> = {},
): ImportResult {
  return {
    error: null,
    stored: true,
    objects: 3,
    bytes: 512,
    duplicates: 0,
    tips: refs.map((r) => ({ oid: r.oid, kind: "commit", peeled: null })),
    used: req.scope.keys,
    commits: refs.map((r) => r.oid),
    cut: { bottom: [], heads: refs.map((r) => r.oid) },
    forgotten: [],
    refs: [...refs],
    ...more,
  };
}

async function imports(
  claim: string,
  path: string,
  init: { method: string; body?: BodyInit; length?: number },
  engine: EnginePort,
): Promise<Response> {
  return handleRepoService(
    new Request("https://repo/imports/" + path, {
      method: init.method,
      headers: {
        authorization: "Bearer " + claim,
        ...(init.length === undefined
          ? {}
          : { "content-length": String(init.length) }),
      },
      ...(init.body === undefined ? {} : { body: init.body }),
    }),
    env,
    { engine },
  );
}

/** An import's start, declaring `size` bytes. */
const sized = (size: number) => ({
  method: "POST",
  body: JSON.stringify({ size }),
});

describe("RepoService /imports", () => {
  it("refuses at its start what would make a repository too large to open, before a byte is sent", async () => {
    const r = await repository("private");
    const claim = await importClaim(OWNER);
    const { engine } = importEngine((req) => bundled(req, []));
    const start = async (size: number): Promise<[number, unknown]> => {
      const res = await imports(claim, `acme/${r.name}`, sized(size), engine);
      return [res.status, await res.json()];
    };
    expect(await start(100e9)).toMatchObject([
      422,
      {
        type: "too-large",
        message: expect.stringMatching(
          /^this import is 100 GB, and githost opens a repository of at most 15 GB/,
        ) as unknown,
      },
    ]);
    // With what's here already.
    await sql(r.repoId, (s) => {
      RepoSql.setGitBytes(s, 14e9);
    });
    expect(await start(2e9)).toMatchObject([
      422,
      {
        message: expect.stringMatching(
          /^this import is 2 GB and the repository already has 14 GB/,
        ) as unknown,
      },
    ]);
    expect((await start(1e9))[0]).toBe(201);
  });

  it("takes work that makes a repository too large to open, and says what won't work", async () => {
    const r = await repository("private");
    const claim = await importClaim(OWNER);
    const { engine } = importEngine((req) =>
      bundled(req, [{ ref: "refs/heads/main", oid: A }]),
    );
    const at = `acme/${r.name}`;
    const { id } = await (
      await imports(claim, at, sized(4), engine)
    ).json<{ id: string }>();
    const part = await (
      await imports(
        claim,
        `${at}/${id}/parts/1`,
        { method: "PUT", body: encoder.encode("PACK"), length: 4 },
        engine,
      )
    ).json();
    // Pushes that came meanwhile.
    await sql(r.repoId, (s) => {
      RepoSql.setGitBytes(s, 15e9);
    });
    const done = await imports(
      claim,
      `${at}/${id}/complete`,
      { method: "POST", body: JSON.stringify({ parts: [part] }) },
      engine,
    );
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({
      messages: [
        expect.stringMatching(
          /^warning: this repository has 15\.1 GB of git history, more than the 15 GB/,
        ),
        expect.stringMatching(/cloning it whole, still work/),
      ],
    });
  });

  it("takes a part through RepoService, and applies a bundle's refs on complete", async () => {
    const r = await repository("private");
    const claim = await importClaim(OWNER);
    const main = { ref: "refs/heads/main", oid: A };
    const { engine, calls } = importEngine((req) => ({
      ...bundled(req, [main]),
      lfs: { files: 2, bytes: 7_000_000, named: [] },
    }));
    const started = await imports(
      claim,
      `acme/${r.name}`,
      sized(
        encoder.encode("# v2 git bundle\n" + A + " refs/heads/main\n\nPACK")
          .byteLength,
      ),
      engine,
    );
    expect(started.status).toBe(201);
    const { id, partSize, direct } = await started.json<{
      id: string;
      partSize: number;
      direct: boolean;
    }>();
    expect(partSize).toBe(64 << 20);
    expect(direct).toBe(false);
    // No R2 S3 credentials here: a part's URL is refused, and PUT carries it.
    const url = await imports(
      claim,
      `acme/${r.name}/${id}/parts/1`,
      { method: "GET" },
      engine,
    );
    expect(url.status).toBe(404);
    await url.body?.cancel();
    const bytes = encoder.encode(
      "# v2 git bundle\n" + A + " refs/heads/main\n\nPACK",
    );
    const put = await imports(
      claim,
      `acme/${r.name}/${id}/parts/1`,
      { method: "PUT", body: bytes, length: bytes.byteLength },
      engine,
    );
    expect(put.status).toBe(200);
    const part = await put.json<{ partNumber: number; etag: string }>();
    expect(part.partNumber).toBe(1);
    const done = await imports(
      claim,
      `acme/${r.name}/${id}/complete`,
      { method: "POST", body: JSON.stringify({ parts: [part] }) },
      engine,
    );
    expect(done.status, await done.clone().text()).toBe(200);
    expect(await done.json()).toEqual({
      results: [{ ref: "refs/heads/main", old: ZERO_OID, new: A, error: null }],
      messages: [
        "2 files are kept in Git LFS, and their contents didn't come (7 MB).",
        `To send them, run git lfs fetch --all, then git lfs push --all ${env.PUBLIC_ORIGIN}/acme/${r.name}.git`,
      ],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.object).toBe(`r${String(r.repoId)}/${id}`);
    expect(calls[0]?.tips).toEqual([]);
    // What a bundle may lean on is what a read by its id may be given.
    expect(calls[0]?.readable).toEqual({ reach: null, fresh: [] });
    // What's coming counts toward the engine's size: an empty repository's is too small for a large one.
    expect(calls[0]?.bytes).toBe(bytes.byteLength);
    expect(
      await sql(r.repoId, (s) => RefsSql.select(s, "refs/heads/main")?.oid),
    ).toBe(A);
    // The pack is recorded, and the uploaded object is gone.
    expect(await sql(r.repoId, (s) => PacksSql.select(s).length)).toBe(1);
    expect(
      await env.packs.head(`tmp/imports/r${String(r.repoId)}/${id}`),
    ).toBeNull();
    expect(
      await sql(r.repoId, (s) => s.exec("SELECT * FROM imports").toArray()),
    ).toEqual([]);
    // Its owner past RepoService's delete: a queued delete that retries, should that one fail.
    expect(
      await sql(r.repoId, (s): unknown[] =>
        s
          .exec<{ keys: string }>(
            "SELECT json_extract(payload, '$.keys') AS keys FROM actor_queue WHERE type = 'releases/delete-objects'",
          )
          .toArray()
          .map((m): unknown => JSON.parse(m.keys)),
      ),
    ).toContainEqual([`tmp/imports/r${String(r.repoId)}/${id}`]);
  });

  it("asks the engine for a push's checks and holds a protected branch's rules", async () => {
    const r = await repository("private", [["refs/heads/main", A]]);
    await sql(r.repoId, (s) =>
      Rules.put(s, "main", { ...Protection.MIGRATED, reviews: null }, null, 1),
    );
    const claim = await importClaim(OWNER);
    const { engine, calls } = importEngine((req) =>
      bundled(req, [{ ref: "refs/heads/main", oid: B }], {
        protected: [{ ref: "refs/heads/main", forced: true, merges: false }],
      }),
    );
    const complete = async (updates?: unknown) => {
      const started = await imports(claim, `acme/${r.name}`, sized(4), engine);
      const { id } = await started.json<{ id: string }>();
      const bytes = encoder.encode("PACK");
      const part = await (
        await imports(
          claim,
          `acme/${r.name}/${id}/parts/1`,
          { method: "PUT", body: bytes, length: bytes.byteLength },
          engine,
        )
      ).json<{ partNumber: number; etag: string }>();
      return imports(
        claim,
        `acme/${r.name}/${id}/complete`,
        {
          method: "POST",
          body: JSON.stringify({
            parts: [part],
            ...(updates === undefined ? {} : { updates }),
          }),
        },
        engine,
      );
    };
    // Asked: the update goes to the engine with its old resolved, and a force-move is refused.
    const asked = await complete([{ ref: "refs/heads/main", new: B }]);
    expect(asked.status).toBe(409);
    expect(await asked.text()).toContain("force pushes are not allowed");
    expect(calls[0]?.updates).toEqual([["refs/heads/main", A, B]]);
    expect(calls[0]?.current).toEqual([]);
    expect(calls[0]?.head).toEqual({ ref: "refs/heads/main", oid: A });
    expect(calls[0]?.pathGrant).toBeNull();
    // A bundle's own refs: the protected ones' current values go instead, and the rule holds.
    const own = await complete();
    expect(own.status).toBe(409);
    expect(await own.text()).toContain("force pushes are not allowed");
    expect(calls[1]?.updates).toBeNull();
    expect(calls[1]?.current).toEqual([["refs/heads/main", A]]);
    expect(
      await sql(r.repoId, (s) => RefsSql.select(s, "refs/heads/main")?.oid),
    ).toBe(A);
  });

  it("holds a protected branch's rule on an import: a review nobody gave, an update the engine didn't check, and one it allows", async () => {
    const r = await repository("private", [["refs/heads/main", A]]);
    const claim = await importClaim(OWNER);
    const main = "refs/heads/main";
    const complete = async (
      rule: Protection.Rule,
      checked: ImportResult["protected"],
    ): Promise<Response> => {
      await sql(r.repoId, (s) => Rules.put(s, "main", rule, null, 1));
      const { engine } = importEngine((req) =>
        bundled(req, [{ ref: main, oid: B }], { protected: checked }),
      );
      const started = await imports(claim, `acme/${r.name}`, sized(4), engine);
      const { id } = await started.json<{ id: string }>();
      const bytes = encoder.encode("PACK");
      const put = await imports(
        claim,
        `acme/${r.name}/${id}/parts/1`,
        { method: "PUT", body: bytes, length: bytes.byteLength },
        engine,
      );
      const part = await put.json<{ partNumber: number; etag: string }>();
      return imports(
        claim,
        `acme/${r.name}/${id}/complete`,
        { method: "POST", body: JSON.stringify({ parts: [part] }) },
        engine,
      );
    };
    const tip = () => sql(r.repoId, (s) => RefsSql.select(s, main)?.oid);
    const open = { ...Protection.MIGRATED, reviews: null };
    const forward = [{ ref: main, forced: false, merges: false }];
    const unreviewed = await complete(
      { ...Protection.MIGRATED, enforceAdmins: true },
      forward,
    );
    expect(unreviewed.status).toBe(409);
    expect(await unreviewed.text()).toContain("pull request");
    expect(await tip()).toBe(A);
    const unchecked = await complete(open, []);
    expect(unchecked.status).toBe(409);
    expect(await unchecked.text()).toContain(
      "more updates than this host checks",
    );
    expect(await tip()).toBe(A);
    const allowed = await complete(open, forward);
    expect(allowed.status, await allowed.clone().text()).toBe(200);
    expect(await tip()).toBe(B);
  });

  it("has the githost tokens in an import revoked, says where they are, and takes it once its importer allows them", async () => {
    const r = await repository("private");
    const claim = await importClaim(OWNER);
    const sent: unknown[] = [];
    const spy = vi
      .spyOn(env.CredentialLeakedQueue, "sendBatch")
      .mockImplementation(async (messages) => {
        sent.push(...[...messages].map((m) => m.body));
        return QUEUED;
      });
    onTestFinished(() => spy.mockRestore());
    const main = { ref: "refs/heads/main", oid: A };
    const H1 = "5".repeat(64);
    const H2 = "6".repeat(64);
    const tokens = [
      { account: 9401, hash: H1, object: B, commit: A, path: "a.txt", line: 3 },
      { account: OWNER_ID, hash: H2, object: B, commit: A },
    ];
    const { engine, calls } = importEngine((req) =>
      bundled(
        req,
        [main],
        req.tokens?.allow.length === 2
          ? { tokens }
          : {
              error: "this write holds githost credentials (2 found)",
              stored: false,
              tokens,
            },
      ),
    );
    const started = await imports(claim, `acme/${r.name}`, sized(4), engine);
    const { id } = await started.json<{ id: string }>();
    const bytes = encoder.encode("PACK");
    const part = await (
      await imports(
        claim,
        `acme/${r.name}/${id}/parts/1`,
        { method: "PUT", body: bytes, length: bytes.byteLength },
        engine,
      )
    ).json<{ partNumber: number; etag: string }>();
    const complete = () =>
      imports(
        claim,
        `acme/${r.name}/${id}/complete`,
        { method: "POST", body: JSON.stringify({ parts: [part] }) },
        engine,
      );
    const told = [
      {
        kind: "credential-leaked",
        accountId: 9401,
        hashes: [H1],
        where: "in an import to a repository on githost",
        kept: false,
      },
      {
        kind: "credential-leaked",
        accountId: OWNER_ID,
        hashes: [H2],
        where: `in an import to acme/${r.name}`,
        kept: false,
      },
    ];
    // Nothing could be sent to be revoked, and the refusal says how to try that again.
    spy.mockRejectedValueOnce(new Error("The queue is down"));
    expect(await (await complete()).text()).toContain(
      "It couldn't be sent to be revoked just now: complete the import again so it is.",
    );
    calls.length = 0;
    const refused = await complete();
    expect(refused.status, await refused.clone().text()).toBe(409);
    const answer = await refused.json<{
      results: unknown;
      messages: string[];
    }>();
    expect(answer.results).toEqual([
      {
        ref: main.ref,
        old: ZERO_OID,
        new: A,
        error: "push declined due to repository rule violations",
      },
    ]);
    expect(answer.messages[0]).toContain("found for refs/heads/main");
    expect(answer.messages).toContain("           path: a.txt:3");
    expect(calls[0]?.tokens).toEqual({ allow: [], report: false });
    expect(sent).toEqual(told);
    expect(
      await sql(r.repoId, (s) => RefsSql.select(s, main.ref)),
    ).toBeUndefined();
    // Allowed where the refusal says, the import that's already uploaded goes in, and its tokens are still sent.
    const at = `/acme/${r.name}/security/secret-scanning/unblock-secret/`;
    const placeholders = answer.messages.flatMap((m) =>
      m.includes(at) ? [m.split("/").at(-1) ?? ""] : [],
    );
    expect(placeholders).toHaveLength(2);
    for (const placeholder_id of placeholders)
      expect(
        (
          await domain(r.repoId).fetch(
            "https://repo.local/secret-scanning/push-protection-bypasses",
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${await testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: OWNER })}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ reason: "used_in_tests", placeholder_id }),
            },
          )
        ).status,
      ).toBe(200);
    sent.length = 0;
    const taken = await complete();
    expect(taken.status, await taken.clone().text()).toBe(200);
    expect([...(calls[1]?.tokens?.allow ?? [])].sort()).toEqual([H1, H2]);
    expect(sent).toEqual(told.map((m) => ({ ...m, kept: true })));
    expect(await sql(r.repoId, (s) => RefsSql.select(s, main.ref)?.oid)).toBe(
      A,
    );
  });

  it("commits an import whose claim expired while the engine imported it, and only on that claim", async () => {
    const r = await repository("private");
    // api's claim lives 1 s here; the engine's import moves the clock past that and the 5 s skew.
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const claim = await importClaim(OWNER, 1_000);
    const other = await importClaim(OWNER, -10_000);
    const main = { ref: "refs/heads/main", oid: A };
    let late: number | undefined;
    const { engine, calls } = importEngine((req) => bundled(req, [main]));
    const slow: EnginePort = {
      ...engine,
      domain: {
        ...engine.domain,
        importPack: async (access, req) => {
          vi.setSystemTime(Date.now() + 7_000);
          // Another expired claim, naming this import's receive, isn't let in late.
          const [row] = await sql(r.repoId, (q) =>
            q.exec<{ id: string }>("SELECT id FROM receives").toArray(),
          );
          if (row === undefined) throw new Error("no receive");
          const res = await domain(r.repoId).fetch(
            `https://repo/imports/${id}/commit`,
            {
              method: "POST",
              headers: {
                authorization: "Bearer " + other,
                "content-type": "application/json",
                "x-githost-receive": row.id,
              },
              body: "{}",
            },
          );
          late = res.status;
          await res.arrayBuffer();
          return engine.domain.importPack(access, req);
        },
      },
    };
    const started = await imports(claim, `acme/${r.name}`, sized(4), slow);
    const { id } = await started.json<{ id: string }>();
    const bytes = encoder.encode("PACK");
    const put = await imports(
      claim,
      `acme/${r.name}/${id}/parts/1`,
      { method: "PUT", body: bytes, length: bytes.byteLength },
      slow,
    );
    const part = await put.json<{ partNumber: number; etag: string }>();
    const done = await imports(
      claim,
      `acme/${r.name}/${id}/complete`,
      { method: "POST", body: JSON.stringify({ parts: [part] }) },
      slow,
    );
    expect(done.status, await done.clone().text()).toBe(200);
    expect(calls).toHaveLength(1);
    // The engine makes room for what's coming, so it's told how large that is.
    expect(calls[0]).toMatchObject({ size: 4 });
    expect(late).toBe(401);
    expect(
      await sql(r.repoId, (s) => RefsSql.select(s, "refs/heads/main")?.oid),
    ).toBe(A);
  });

  it("refuses an update the caller's role doesn't allow, all or nothing, and a reader's start", async () => {
    const r = await repository("private", [["refs/heads/main", A]]);
    const claim = await importClaim(OWNER);
    const { engine } = importEngine((req) =>
      bundled(req, [{ ref: "refs/heads/main", oid: B }]),
    );
    const started = await imports(claim, `acme/${r.name}`, sized(4), engine);
    const { id } = await started.json<{ id: string }>();
    const bytes = encoder.encode("PACK");
    const put = await imports(
      claim,
      `acme/${r.name}/${id}/parts/1`,
      { method: "PUT", body: bytes, length: bytes.byteLength },
      engine,
    );
    const part = await put.json<{ partNumber: number; etag: string }>();
    const done = await imports(
      claim,
      `acme/${r.name}/${id}/complete`,
      {
        method: "POST",
        body: JSON.stringify({
          parts: [part],
          updates: [
            { ref: "refs/heads/main", new: B },
            { ref: "refs/for/main", new: B },
          ],
        }),
      },
      engine,
    );
    expect(done.status).toBe(409);
    const { results } = await done.json<{
      results: { ref: string; old: string; error: string | null }[];
    }>();
    expect(results[0]?.old).toBe(A);
    expect(results.every((x) => x.error !== null)).toBe(true);
    expect(
      await sql(r.repoId, (s) => RefsSql.select(s, "refs/heads/main")?.oid),
    ).toBe(A);
    // The refusal keeps the upload: the same import completes again, with what's allowed, and
    // takes the object as it stands (the parts aren't completed twice).
    expect(
      await sql(r.repoId, (s) =>
        s
          .exec<{ size: number | null; receive: string | null }>(
            "SELECT size, receive FROM imports",
          )
          .toArray(),
      ),
    ).toEqual([{ size: bytes.byteLength, receive: null }]);
    const again = await imports(
      claim,
      `acme/${r.name}/${id}/complete`,
      {
        method: "POST",
        body: JSON.stringify({
          parts: [part],
          updates: [{ ref: "refs/heads/main", new: B }],
        }),
      },
      engine,
    );
    expect(again.status, await again.clone().text()).toBe(200);
    expect(
      await sql(r.repoId, (s) => RefsSql.select(s, "refs/heads/main")?.oid),
    ).toBe(B);
    expect(
      await sql(r.repoId, (s) => s.exec("SELECT * FROM imports").toArray()),
    ).toEqual([]);
    expect(
      await env.packs.head(`tmp/imports/r${String(r.repoId)}/${id}`),
    ).toBeNull();

    r.tenant.role = "read";
    const reader = await imports(
      await importClaim(OTHER),
      `acme/${r.name}`,
      sized(4),
      engine,
    );
    expect(reader.status).toBe(403);
    await reader.body?.cancel();
  });

  it("holds MAX_OPEN_IMPORTS however many starts arrive at once", async () => {
    const r = await repository("private");
    const claim = await importClaim(OWNER);
    const { engine } = importEngine((req) => bundled(req, []));
    const statuses = await Promise.all(
      Array.from({ length: MAX_OPEN_IMPORTS + 3 }, async () => {
        const res = await imports(claim, `acme/${r.name}`, sized(4), engine);
        await res.body?.cancel();
        return res.status;
      }),
    );
    expect(statuses.filter((x) => x === 201)).toHaveLength(MAX_OPEN_IMPORTS);
    expect(statuses.filter((x) => x === 409)).toHaveLength(3);
    expect(
      await sql(
        r.repoId,
        (s) => s.exec("SELECT * FROM imports").toArray().length,
      ),
    ).toBe(MAX_OPEN_IMPORTS);
    // The refused starts' reservations are released, each once.
    await runInDurableObject(
      domain(r.repoId),
      (_i, state: DurableObjectState) => {
        state.storage.sql.exec(
          "DELETE FROM actor_queue WHERE type = 'imports/expire'",
        );
      },
    );
    await drain(r.repoId);
    expect(r.tenant.settles.filter((x) => x.bytes === 0)).toHaveLength(3);
  });

  it("reserves an import's declared size from its start, takes only parts that make it, and releases it when the import goes", async () => {
    const r = await repository("private");
    const claim = await importClaim(OWNER);
    const { engine } = importEngine((req) => bundled(req, []));
    // A start names its size.
    const bare = await imports(
      claim,
      `acme/${r.name}`,
      { method: "POST" },
      engine,
    );
    expect(bare.status).toBe(422);
    await bare.body?.cancel();
    // Past the payer's storage, it's refused, and nothing is opened.
    r.tenant.overLimit = true;
    const over = await imports(
      claim,
      `acme/${r.name}`,
      sized(PART + 1),
      engine,
    );
    expect(over.status).toBe(403);
    expect(await over.text()).toContain("over its storage limit");
    expect(
      await sql(r.repoId, (s) => s.exec("SELECT * FROM imports").toArray()),
    ).toEqual([]);
    r.tenant.overLimit = false;
    const started = await imports(
      claim,
      `acme/${r.name}`,
      sized(PART + 4),
      engine,
    );
    expect(started.status).toBe(201);
    const { id, size, parts } = await started.json<{
      id: string;
      size: number;
      parts: number;
    }>();
    expect([size, parts]).toEqual([PART + 4, 2]);
    expect(r.tenant.reserved).toEqual([PART + 1, PART + 4]);
    // Each part is the length the size makes it, and there are as many as it makes.
    const put = async (n: number, bytes: number): Promise<Response> =>
      await imports(
        claim,
        `acme/${r.name}/${id}/parts/${String(n)}`,
        { method: "PUT", body: new Uint8Array(bytes), length: bytes },
        engine,
      );
    const short = await put(2, 3);
    expect(short.status).toBe(400);
    expect(await short.text()).toContain("part 2 of this import is 4 bytes");
    const third = await put(3, 4);
    expect(third.status).toBe(400);
    expect(await third.text()).toContain("this import has 2 parts");
    const last = await put(2, 4);
    expect(last.status).toBe(200);
    await last.body?.cancel();
    // Abandoned, it counts until it goes; then its reservation is released.
    expect(r.tenant.settles).toEqual([]);
    await drain(r.repoId);
    expect(
      await sql(r.repoId, (s) => s.exec("SELECT * FROM imports").toArray()),
    ).toEqual([]);
    expect(r.tenant.settles).toEqual([
      {
        reservationId: "res-" + String(r.repoId) + "-2",
        bytes: 0,
      },
    ]);
  });

  it("hands an import's reservation to its first complete's receive", async () => {
    const r = await repository("private");
    const claim = await importClaim(OWNER);
    const { engine } = importEngine((req) =>
      bundled(req, [{ ref: "refs/heads/main", oid: A }]),
    );
    const { id } = await (
      await imports(claim, `acme/${r.name}`, sized(4), engine)
    ).json<{ id: string }>();
    const bytes = encoder.encode("PACK");
    const part = await (
      await imports(
        claim,
        `acme/${r.name}/${id}/parts/1`,
        { method: "PUT", body: bytes, length: bytes.byteLength },
        engine,
      )
    ).json<{ partNumber: number; etag: string }>();
    const done = await imports(
      claim,
      `acme/${r.name}/${id}/complete`,
      { method: "POST", body: JSON.stringify({ parts: [part] }) },
      engine,
    );
    expect(done.status, await done.clone().text()).toBe(200);
    await done.body?.cancel();
    // One reservation, the start's: the receive settled it, and nothing released it twice.
    expect(r.tenant.reserved).toEqual([4]);
    await drain(r.repoId);
    expect(r.tenant.settles).toHaveLength(1);
  });

  it("holds at most MAX_OPEN_IMPORTS open, and refuses more than 5,000 updates before the engine", async () => {
    const r = await repository("private");
    const claim = await importClaim(OWNER);
    const { engine, calls } = importEngine((req) => bundled(req, []));
    const ids: string[] = [];
    for (let i = 0; i < MAX_OPEN_IMPORTS; i += 1) {
      const res = await imports(claim, `acme/${r.name}`, sized(4), engine);
      expect(res.status).toBe(201);
      ids.push((await res.json<{ id: string }>()).id);
    }
    const fifth = await imports(claim, `acme/${r.name}`, sized(4), engine);
    expect(fifth.status).toBe(409);
    expect(await fifth.text()).toContain(
      `at most ${String(MAX_OPEN_IMPORTS)} imports open`,
    );
    const bytes = encoder.encode("PACK");
    const [id = ""] = ids;
    const part = await (
      await imports(
        claim,
        `acme/${r.name}/${id}/parts/1`,
        { method: "PUT", body: bytes, length: bytes.byteLength },
        engine,
      )
    ).json<{ partNumber: number; etag: string }>();
    const many = await imports(
      claim,
      `acme/${r.name}/${id}/complete`,
      {
        method: "POST",
        body: JSON.stringify({
          parts: [part],
          updates: Array.from({ length: 5_001 }, (_, i) => ({
            ref: "refs/tags/v" + String(i),
            new: A,
          })),
        }),
      },
      engine,
    );
    expect(many.status).toBe(413);
    expect(await many.text()).toContain(TOO_MANY_IMPORT_UPDATES);
    expect(calls).toEqual([]);
  });

  it("answers 422 when the engine rejects the import, and applies nothing", async () => {
    const r = await repository("private");
    const claim = await importClaim(OWNER);
    const { engine } = importEngine((req) =>
      bundled(req, [], { error: "missing objects", stored: false }),
    );
    const { id } = await (
      await imports(claim, `acme/${r.name}`, sized(4), engine)
    ).json<{ id: string }>();
    const bytes = encoder.encode("PACK");
    const part = await (
      await imports(
        claim,
        `acme/${r.name}/${id}/parts/1`,
        { method: "PUT", body: bytes, length: bytes.byteLength },
        engine,
      )
    ).json<{ partNumber: number; etag: string }>();
    const done = await imports(
      claim,
      `acme/${r.name}/${id}/complete`,
      {
        method: "POST",
        body: JSON.stringify({
          parts: [part],
          updates: [{ ref: "refs/heads/main", new: A }],
        }),
      },
      engine,
    );
    expect(done.status).toBe(422);
    expect(await done.text()).toContain("missing objects");
    expect(
      await sql(r.repoId, (s) => RefsSql.select(s, "refs/heads/main")),
    ).toBeUndefined();
  });

  it("served, failed and abandoned: nothing is left under tmp/imports, and no upload open", async () => {
    const r = await repository("private");
    const claim = await importClaim(OWNER);
    const main = { ref: "refs/heads/main", oid: A };
    const object = (id: string) => `r${String(r.repoId)}/${id}`;
    const refused = new Set<string>();
    const { engine } = importEngine((req) =>
      refused.has(req.object)
        ? bundled(req, [], { error: "missing objects", stored: false })
        : bundled(req, [main]),
    );
    const bytes = encoder.encode("PACK");
    const start = async () => {
      const { id } = await (
        await imports(claim, `acme/${r.name}`, sized(4), engine)
      ).json<{ id: string }>();
      const part = await (
        await imports(
          claim,
          `acme/${r.name}/${id}/parts/1`,
          { method: "PUT", body: bytes, length: bytes.byteLength },
          engine,
        )
      ).json<{ partNumber: number; etag: string }>();
      const uploadId = await sql(
        r.repoId,
        (s) =>
          s
            .exec<{
              u: string;
            }>("SELECT upload_id AS u FROM imports WHERE import_id = ?", id)
            .one().u,
      );
      return { id, part, uploadId, key: `tmp/imports/${object(id)}` };
    };
    const complete = async (i: { id: string; part: unknown }) =>
      (
        await imports(
          claim,
          `acme/${r.name}/${i.id}/complete`,
          { method: "POST", body: JSON.stringify({ parts: [i.part] }) },
          engine,
        )
      ).status;
    /** Whether R2 still has the upload open: a part it takes. */
    const isOpen = async (i: { key: string; uploadId: string }) => {
      try {
        await env.packs
          .resumeMultipartUpload(i.key, i.uploadId)
          .uploadPart(9, "probe");
        return true;
      } catch {
        return false;
      }
    };
    const left = async () =>
      (
        await env.packs.list({
          prefix: `tmp/imports/r${String(r.repoId)}/`,
        })
      ).objects.map((o) => o.key);

    const served = await start();
    expect(await complete(served)).toBe(200);
    const failed = await start();
    refused.add(object(failed.id));
    expect(await complete(failed)).toBe(422);
    const abandoned = await start();
    expect(await left()).toEqual([failed.key]);
    expect(await isOpen(abandoned)).toBe(true);

    await drain(r.repoId);
    expect(await left()).toEqual([]);
    expect(await isOpen(abandoned)).toBe(false);
    expect(
      await sql(r.repoId, (s) => s.exec("SELECT * FROM imports").toArray()),
    ).toEqual([]);
  });

  it("aborts an upload left open at its expiry, and forgets it", async () => {
    const r = await repository("private");
    const claim = await importClaim(OWNER);
    const { engine } = importEngine((req) => bundled(req, []));
    const { id } = await (
      await imports(claim, `acme/${r.name}`, sized(4), engine)
    ).json<{ id: string }>();
    await drain(r.repoId);
    expect(
      await sql(r.repoId, (s) => s.exec("SELECT * FROM imports").toArray()),
    ).toEqual([]);
    const bytes = encoder.encode("PACK");
    const late = await imports(
      claim,
      `acme/${r.name}/${id}/parts/1`,
      { method: "PUT", body: bytes, length: bytes.byteLength },
      engine,
    );
    expect(late.status).toBe(404);
    await late.body?.cancel();
  });
});
