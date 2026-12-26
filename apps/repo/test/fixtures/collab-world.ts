// A harness for collab's aspects (issues, pulls) over real DO SQL: each case borrows a fresh
// RepoDomain's storage (never constructed), applies the migrations collab's aspects and their shell
// neighbors need (queue, events, issues, pulls, merge, merge queue, protection, ci, refs, …),
// and builds a Context around the repository fixture. Ops take the route's can() answer as
// Issues.Acting, so no claims or ports are exercised here.
import type * as Acts from "../../src/acts/acts.ts";
import { actOf } from "./acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { unusedForks } from "./forks-port.ts";
import { env } from "cloudflare:workers";
import { reads } from "@githost/directory/d1";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { applyAspectMigrations } from "@githost/lib/migrate";
import * as EventsSql from "../../src/events/events-sql.ts";
import type * as Issues from "../../src/issues/issues.ts";
import { HttpError } from "@githost/lib/http-error";
import type * as Merge from "../../src/merge/merge.ts";
import * as RepoSql from "../../src/repo/repo-sql.ts";
import type { Role } from "../../src/repo/actions.ts";
import { MIGRATIONS, type RepoDomain } from "../../src/repo/repo-domain.ts";
import type * as PullsTold from "../../src/pulls/pulls-told.ts";
import type * as Repo from "../../src/repo/repo.ts";
import { repo } from "./repo-values.ts";
import { noEngine } from "./engine-fake.ts";
import { NO_JOBS } from "./jobs-fake.ts";
import { NO_PLANNER } from "./planner-fake.ts";
import { NO_BEACON } from "./beacon-fake.ts";
import { NO_CROSS_REFS, NO_PROJECTS } from "./cross-refs-fake.ts";
import { NO_WEBHOOKS } from "./webhooks-fake.ts";
import { recorded } from "../../src/repo/acting.ts";

const T0 = Date.UTC(2026, 11, 14, 12);
const OWNER = 11;
const PERSON = 22;
const AGENT = 44;
const OTHER = 33;

/** Someone acting with `role`. */
function acting(
  accountId: number,
  role: Role | null,
  ownerId: number | null = null,
): Issues.Acting {
  return recorded({
    actor: { accountId, ownerId },
    role,
    relation:
      role === "admin" ? "owner" : role === null ? "none" : "collaborator",
    act: actOf(accountId, ownerId, { role }),
  });
}

/** `acting`, its act changed. */
const withAct = (
  acting: Issues.Acting,
  over: Partial<Acts.Def>,
): Issues.Acting => ({ ...acting, act: { ...acting.act, ...over } });

/** `acting`, its credential held to the branches every one of `refs` matches. */
const onBranches = (
  acting: Issues.Acting,
  refs: Acts.Credential["refs"],
): Issues.Acting =>
  withAct(acting, { credential: { ...acting.act.credential, refs } });

/** Reviewers who all may still write here, whoever they are. */
const ALL_WRITE: Merge.Reviewers = new (class extends Map<number, boolean> {
  override get(): boolean {
    return true;
  }
})();

const ports: Repo.Ports = {
  beacon: NO_BEACON,
  crossRefs: NO_CROSS_REFS,
  projectFacts: NO_PROJECTS,
  webhooks: NO_WEBHOOKS,
  forks: unusedForks,
  jobs: NO_JOBS,
  planner: NO_PLANNER,
  tenant: {
    role: () => Promise.reject(new Error("collab ops never ask the Tenant")),
    roles: () => Promise.reject(new Error("no roles batch here")),
    standing: () => Promise.reject(new Error("no standing reads here")),
    reserve: () => Promise.reject(new Error("collab ops never reserve")),
    countImages: () => Promise.resolve(),
    chargeCi: () => Promise.resolve(),
    addAgentCi: () => Promise.resolve(),
    places: () => Promise.reject(new Error("no places here")),
    admitCi: () => Promise.resolve({ ok: true as const }),
    settle: () => Promise.reject(new Error("collab ops never settle")),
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
    teamIds: () => Promise.resolve([]),
    startable: async (_home, b) => ({
      states: b.agents.map(() => "could" as const),
    }),
    expandTeams: () => Promise.resolve({ members: [], next: null }),
    teamMembers: () => Promise.resolve({ members: [], next: null }),
    approvers: () => Promise.resolve([]),
    owns: async () => false,
    madeBy: () => Promise.resolve(null),
    hasMember: async () => false,
    issueTypes: async () => [],
    deliver: () => Promise.reject(new Error("collab ops never deliver")),
    removeStatus: () => Promise.resolve(),
    isPublic: async () => true,
    audit: () => Promise.resolve(),
    unlist: () => Promise.reject(new Error("collab ops never unlist")),
  },
  engine: noEngine,
  inbox: {
    deliver: () => Promise.reject(new Error("collab ops never deliver")),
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
    markDeleted: () => Promise.reject(new Error("unused")),
    restore: () => Promise.reject(new Error("unused")),
    release: () => Promise.reject(new Error("unused")),
    placeholders: () => Promise.resolve(new Map()),
    codeOwners: () => Promise.resolve({ owner: null, ids: new Map() }),
    authors: async () => new Map(),
    logins: async () => new Map(),
    move: () => Promise.reject(new Error("unused")),
    siteAdmins: () => Promise.resolve({ owner: null, ids: [] }),
    whoAct: () => Promise.resolve(new Set()),
    peopleOf: () => Promise.resolve([]),
    askHearers: () => Promise.resolve({ owner: null, saver: null, people: [] }),
    takenNames: () => Promise.reject(new Error("unused")),
    ids: () => Promise.reject(new Error("unused")),
    rename: () => Promise.resolve("renamed" as const),
  },
};

let next = 0;

/** Run `fn` with a ContextAccess over a fresh object's SQL, with collab's tables. */
async function withCollab<T>(
  fn: (access: Repo.ContextAccess) => T,
): Promise<T> {
  next += 1;
  const stub = env.RepoDomain.getByName(
    "collab-" + String(next),
  ) as DurableObjectStub<RepoDomain>;
  return runInDurableObject(
    stub,
    (_instance: RepoDomain, state: DurableObjectState) => {
      applyAspectMigrations(state.storage, MIGRATIONS);
      // The repository's row, as construction leaves it: replication reads it when collab records.
      RepoSql.insert(state.storage.sql, repo, repo.createdAt);
      const context: Repo.Context = {
        env,
        state,
        storage: state.storage,
        sql: state.storage.sql,
        entity: repo,
        activeStream: undefined,
        directory: reads(env.directory),
        ports,
      };
      return fn({ context, claims: undefined, iss: undefined });
    },
  );
}

/** The HttpError `fn` throws; fails when it throws none. */
function thrown(fn: () => unknown): HttpError {
  try {
    fn();
  } catch (e) {
    if (e instanceof HttpError) return e;
    throw e;
  }
  throw new Error("expected an HttpError");
}

/** The actor queue's messages: their types and when each is due. */
function queued(
  access: Repo.ContextAccess,
): { readonly type: string; readonly scheduled: number }[] {
  return access.context.sql
    .exec<{ type: string; scheduled: number }>(
      "SELECT type, scheduled FROM actor_queue ORDER BY messageId",
    )
    .toArray();
}

/** What's queued for an agent's Account of what was done on its pull requests, in order. */
function toldOf(access: Repo.ContextAccess): PullsTold.Message[] {
  return access.context.sql
    .exec<{ payload: string }>(
      "SELECT payload FROM actor_queue WHERE type = 'pulls/told' ORDER BY messageId",
    )
    .toArray()
    .map((m) => JSON.parse(m.payload) as PullsTold.Message);
}

/** The event types appended so far, in order. */
function eventTypes(access: Repo.ContextAccess): string[] {
  return EventsSql.selectAfter(access.context.sql, 0, 1000).map((e) => e.type);
}

export {
  ALL_WRITE,
  T0,
  OWNER,
  PERSON,
  AGENT,
  OTHER,
  acting,
  withAct,
  onBranches,
  withCollab,
  thrown,
  eventTypes,
  queued,
  toldOf,
};
