// The Repo shell: construction, the gate, can()'s two refusals, and the delete saga's request part.
// Tenant and the directory are fakes on the Domain's ports, so each call they get is visible.
import * as Acts from "../src/acts/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import type { SqlStorage } from "@cloudflare/workers-types";
import { unusedForks } from "./fixtures/forks-port.ts";
import { env } from "cloudflare:workers";
import { reads } from "@githost/directory/d1";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Principal } from "@githost/lib/claims";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Pitr from "../src/repo/pitr.ts";
import { endPitr, goBack, momentOf } from "./fixtures/recovery.ts";
import * as PitrOps from "../src/repo/pitr-ops.ts";
import { MOST } from "../src/code/code-door.ts";
import type * as Repo from "../src/repo/repo.ts";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { declared, overDeclared, ownRowsOf, type Use } from "./rows-of.ts";
import { REPO_ROUTES } from "../src/repo/repo-routes.ts";
import * as ForksSql from "../src/forks/forks-sql.ts";
import { OBJECT_ROUTES, OBJECT_ROWS } from "../src/routes.ts";
import * as PacksActor from "../src/packs/packs-actor.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as SwapHold from "../src/packs/swap-hold.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as ReplicationOps from "../src/replication/replication-ops.ts";
import * as RepoActor from "../src/repo/repo-actor.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";

const ZERO = "0".repeat(40);
import { enginePacks } from "./fixtures/engine-fake.ts";
import { NO_CROSS_REFS, NO_PROJECTS } from "./fixtures/cross-refs-fake.ts";
import { NO_WEBHOOKS } from "./fixtures/webhooks-fake.ts";
import { NO_JOBS } from "./fixtures/jobs-fake.ts";
import { NO_PLANNER } from "./fixtures/planner-fake.ts";

const OWNER = 11;
const OTHER = 22;
const MEMBER = 33;

interface Fakes {
  readonly calls: string[];
  /** Whether the Tenant takes deliveries; while false, each one fails as unreachable. */
  readonly tenant: {
    /** The organization's owners, where the repository's Tenant is one. */
    readonly owners: Set<number>;
    up: boolean;
    full: boolean;
    /** Whether it takes the audit log's copies. */
    audits: boolean;
    /** The role anyone gets from the repository being public, which puts no one inside. */
    floor: Reach.RoleAnswer["role"];
    /** Whether it lists the repository as public. */
    isPublic: boolean;
    /** What it says it has taken of the stream, where that's more than it was sent. */
    ahead: number;
  };
  /** Every audit entry a Tenant was sent, with which Tenant and whose log, in order. */
  readonly audited: (Audit.Entry & { home: number; origin: string })[];
  /** With what an unlist said purged it. */
  readonly causes: (Audit.Cause | null)[];
  /** Every event the Tenant took, in order. */
  readonly sent: { readonly type: string; readonly createdAt?: number }[];
  /** The epoch each delivery to the Tenant came under, in order. */
  readonly epochs: number[];
  /** The engine's R2 (enginePacks): the keys stored, and its list and delete calls. */
  readonly stored: Set<string>;
  readonly packCalls: string[];
  /** The beacon's purges, by repository id; `ok` false: each is refused (the purge rate). */
  readonly beacon: { ok: boolean; readonly purged: number[] };
  readonly ports: Repo.Ports;
}

function fakes(
  roles: ReadonlyMap<number, Reach.RoleAnswer["role"]> = new Map(),
): Fakes {
  const calls: string[] = [];
  const renamedRepos = new Set<number>();
  const tenant: Fakes["tenant"] = {
    owners: new Set(),
    up: true,
    full: false,
    audits: true,
    floor: null,
    isPublic: true,
    ahead: 0,
  };
  const audited: Fakes["audited"] = [];
  const causes: Fakes["causes"] = [];
  const sent: { readonly type: string; readonly createdAt?: number }[] = [];
  const epochs: number[] = [];
  const stored = new Set<string>();
  const packCalls: string[] = [];
  const beacon = { ok: true, purged: [] as number[] };
  return {
    calls,
    tenant,
    audited,
    causes,
    stored,
    packCalls,
    sent,
    epochs,
    beacon,
    ports: {
      beacon: {
        purge: async (repoId) => {
          beacon.purged.push(repoId);
          return beacon.ok;
        },
      },
      crossRefs: NO_CROSS_REFS,
      projectFacts: NO_PROJECTS,
      webhooks: NO_WEBHOOKS,
      forks: unusedForks,
      jobs: NO_JOBS,
      planner: NO_PLANNER,
      tenant: {
        roles: () => Promise.reject(new Error("no roles batch here")),
        role: async (_t, q) => {
          calls.push(`role ${String(q.accountId)}`);
          return {
            role: roles.get(q.accountId) ?? tenant.floor,
            inside: (roles.get(q.accountId) ?? null) !== null,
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
          };
        },
        standing: () => Promise.reject(new Error("no standing reads here")),
        reserve: async (_t, r) => {
          calls.push(`reserve ${String(r.repoId)}`);
          return tenant.full
            ? {
                ok: false,
                reason: "over-limit",
                message: "the plan's repositories are used",
              }
            : { ok: true, reservationId: "res-1" };
        },
        countImages: () => Promise.resolve(),
        chargeCi: () => Promise.resolve(),
        addAgentCi: () => Promise.resolve(),
        places: () => Promise.reject(new Error("no places here")),
        admitCi: () => Promise.resolve({ ok: true as const }),
        settle: async (_t, s) => {
          calls.push(
            `settle ${s.id ?? s.reservationId ?? (s.gone === true ? "gone" : "total")}`,
          );
        },
        // The payer is past 80% of its storage; while the Tenant is down, the read fails.
        usage: async () => {
          if (!tenant.up) throw new Error("tenant unreachable");
          return {
            limits: {
              unlimited: false,
              plan: "free",
              label: "Free",
              account: "mona",
              page: "https://githost.test/settings/billing",
              grace: 1.1,
              storageBytes: 1000,
              repoCount: 3,
              ciSeconds: 60_000,
            },
            usage: {
              storageBytes: 850,
              reservedBytes: 0,
              repoCount: 1,
              ciSeconds: 0,
              period: "2026-12",
              engineSeconds: 0,
            },
            warnings: [{ limit: "storage", level: 80 }],
          };
        },
        teamIds: async () => [],
        startable: async (_home, b) => ({
          states: b.agents.map(() => "could" as const),
        }),
        expandTeams: async () => ({ members: [], next: null }),
        teamMembers: async () => ({ members: [], next: null }),
        approvers: () => Promise.resolve([]),
        owns: async (_t, id) => tenant.owners.has(id),
        madeBy: () => Promise.resolve(null),
        hasMember: async () => false,
        issueTypes: async () => [],
        deliver: async (_t, b) => {
          if (!tenant.up) throw new Error("tenant unreachable");
          epochs.push(b.stream.epoch ?? 0);
          for (const e of b.events)
            sent.push(
              e as { readonly type: string; readonly createdAt?: number },
            );
          return {
            acked: Math.max(tenant.ahead, b.events.at(-1)?.seq ?? 0),
            refused: [],
          };
        },
        removeStatus: () => Promise.resolve(),
        audit: async (home, { origin, copies }) => {
          if (!tenant.audits) throw new Error("tenant unreachable");
          for (const { entry } of copies)
            audited.push({
              ...(JSON.parse(entry) as Audit.Entry),
              home,
              origin,
            });
        },
        isPublic: async () => {
          if (!tenant.up) throw new Error("tenant unreachable");
          return tenant.isPublic;
        },
        unlist: async (_t, repoId, cause) => {
          causes.push(cause);
          calls.push(`unlist ${String(repoId)}`);
        },
      },
      // Listed two at a time, so a purge takes more than one page.
      engine: {
        ...enginePacks(stored, packCalls, 2),
        // A new default branch's hooks: none, with nothing in `.githost/`.
        code: async <A>() => ({
          ok: true as const,
          value: { refs: [] } as A,
        }),
      },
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
        restore: async (repoId) => {
          calls.push(`restore ${String(repoId)}`);
        },
        wikiOf: async () => null,
        markDeleted: async (repoId, deletedBy) => {
          calls.push(
            `markDeleted ${String(repoId)}` +
              (deletedBy === null ? "" : ` by ${String(deletedBy)}`),
          );
        },
        release: async (repoId) => {
          calls.push(`release ${String(repoId)}`);
        },
        placeholders: () => Promise.resolve(new Map()),
        codeOwners: async () => ({ owner: null, ids: new Map() }),
        // Every account asked about is an agent named `person/scout`.
        authors: async () => new Map(),
        logins: async (ids) => new Map(ids.map((id) => [id, "person/scout"])),
        move: async (repoId, ownerId, tenantId) => {
          calls.push(
            `move ${String(repoId)} ${String(ownerId)} ${String(tenantId)}`,
          );
          return ownerId === TAKEN_OWNER && !renamedRepos.has(repoId)
            ? "taken"
            : "moved";
        },
        ids: async () => new Map<string, number>(),
        siteAdmins: () => Promise.resolve({ owner: "acme", ids: [71] }),
        whoAct: () => Promise.resolve(new Set()),
        peopleOf: () => Promise.resolve([]),
        askHearers: () =>
          Promise.resolve({ owner: null, saver: null, people: [] }),
        takenNames: async (_owners, names) => {
          calls.push(`taken ${names.join(",")}`);
          // The owner already has the first candidate: the second is free.
          return new Set([names[0]?.toLowerCase() ?? ""]);
        },
        rename: async (repoId, name) => {
          calls.push(`rename ${String(repoId)} ${name}`);
          if (name !== "taken") renamedRepos.add(repoId);
          return name === "taken" ? "taken" : "renamed";
        },
      },
    },
  };
}

/** An owner who already has a repository named as the one transferred to it. */
const TAKEN_OWNER = 77;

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
  ownerId: number = OWNER,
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
      tenantId: ownerId,
      name: "web",
      visibility,
    }),
  });
  expect(made.status).toBe(201);
  return { stub, name, repoId };
}

/** Three packs of the repository's own in the engine's R2, and one of another repository's. */
function storePacks(f: Fakes, repoId: number): void {
  for (const k of ["a", "b", "c"]) f.stored.add(`r${String(repoId)}/${k}.pack`);
  f.stored.add("r999999/other.pack");
  // A code search segment of its own, and another repository's.
  f.stored.add(`search/r${String(repoId)}/1-a.seg`);
  f.stored.add("search/r999999/1-b.seg");
}

/** An item the Tenant was sent, as far as these tests read it. */
type Told = {
  readonly type: string;
  readonly visibility?: string;
  readonly hasWiki?: boolean;
  readonly publicStatuses?: boolean;
};

/** Run the alarm until nothing due is left (or the object is wiped): each scheduled step made due. */
async function drain(stub: DurableObjectStub<RepoDomain>): Promise<void> {
  for (let i = 0; i < 6; i += 1)
    await runInDurableObject(
      stub,
      async (instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const live = sql
          .exec("SELECT name FROM sqlite_master WHERE name = 'actor_queue'")
          .toArray();
        if (live.length === 0) return;
        // Everything due now, but the window's end: that's the test's to move.
        sql.exec(
          "UPDATE actor_queue SET scheduled = 0, heldUntil = NULL WHERE type != 'repo/purge'",
        );
        QueueSql.forgetAll();
        await instance.alarm();
      },
    );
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

describe("Repo shell", () => {
  it("answers not found from an object nobody constructed, and keeps no tables there", async () => {
    const stub = env.RepoDomain.getByName(
      "r987654",
    ) as DurableObjectStub<RepoDomain>;
    for (const [method, path] of [
      ["POST", "/restore"],
      ["GET", "/"],
      ["DELETE", "/"],
    ] as const) {
      const res = await stub.fetch("https://repo" + path, {
        method,
        headers: await as(OWNER),
      });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    await runInDurableObject(
      stub,
      (_: RepoDomain, state: DurableObjectState) => {
        const tables = state.storage.sql
          .exec(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
          )
          .toArray();
        expect(tables).toEqual([]);
      },
    );
  });
  it("constructs once, only from repo's own create", async () => {
    const f = fakes();
    const { stub } = await repo("private", f);
    const again = await stub.fetch("https://repo/", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " +
          (await testSeal({
            iss: "repo",
            key: TEST_KEYS.repoPrivate,
            sub: { kind: "service", purpose: "construct", anonymous: true },
          })),
      },
      body: JSON.stringify({
        repoId: 1,
        ownerId: 1,
        tenantId: 1,
        name: "x",
        visibility: "public",
      }),
    });
    expect(again.status).toBe(409);
    const fromApi = await stub.fetch("https://repo/", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " +
          (await testSeal({
            iss: "api",
            key: TEST_KEYS.apiPrivate,
            sub: { kind: "service", purpose: "construct", anonymous: true },
          })),
      },
      body: "{}",
    });
    expect(fromApi.status).toBe(403);
    expect(await fromApi.json()).toMatchObject({ type: "service-refused" });
  });

  it("answers the owner with no Tenant call, and a stranger to a private repository not-found", async () => {
    const f = fakes();
    const { stub } = await repo("private", f);
    const mine = await stub.fetch("https://repo/", {
      headers: await as(OWNER),
    });
    expect(mine.status).toBe(200);
    const view = await mine.json<Repo.View>();
    expect(view.permission).toBe("admin");
    expect(f.calls).toEqual([]);
    const theirs = await stub.fetch("https://repo/", {
      headers: await as(OTHER),
    });
    expect(theirs.status).toBe(404);
    expect(f.calls).toEqual([`role ${String(OTHER)}`]);
    const anonymous = await stub.fetch("https://repo/");
    expect(anonymous.status).toBe(404);
  });

  it("tells a page of changes to try again when there's no place for it: only where nobody's signed in, and never of a repository they can't read", async () => {
    const page = "https://repo/?page=changes";
    /** As many as there are places for, none of which goes on to its code. */
    const fill = (stub: DurableObjectStub<RepoDomain>): Promise<number[]> =>
      Promise.all(
        Array.from({ length: MOST }, async () => {
          const r = await stub.fetch(page);
          await r.text();
          return r.status;
        }),
      );
    const open = (await repo("public", fakes())).stub;
    expect(new Set(await fill(open))).toEqual(new Set([200]));
    const busy = await open.fetch(page);
    expect(busy.status).toBe(503);
    expect(busy.headers.get("retry-after")).toBe("15");
    expect(await busy.json()).toMatchObject({ type: "visitors-busy" });
    expect((await open.fetch("https://repo/")).status).toBe(200);
    expect((await open.fetch(page, { headers: await as(OWNER) })).status).toBe(
      200,
    );
    const hidden = (await repo("private", fakes())).stub;
    const before = await hidden.fetch(page);
    await fill(hidden);
    const after = await hidden.fetch(page);
    expect([after.status, await after.text()]).toEqual([
      before.status,
      await before.text(),
    ]);
    expect(after.status).toBe(404);
  });

  it("says who is inside, keeps no record before a pass, and gives only an administrator the payer's usage", async () => {
    const f = fakes(new Map([[MEMBER, "read"]]));
    f.tenant.floor = "read";
    const { stub } = await repo("public", f);
    const view = async (
      headers: Record<string, string>,
    ): Promise<Repo.View> => {
      const r = await stub.fetch("https://repo/", { headers });
      expect(r.status).toBe(200);
      return r.json<Repo.View>();
    };
    const owner = await view(await as(OWNER));
    expect(owner).toMatchObject({
      inside: true,
    });
    expect(owner.usage?.warnings).toEqual([{ limit: "storage", level: 80 }]);
    // A reader by grant is inside; someone reading only because it's public isn't; neither sees usage.
    expect(await view(await as(MEMBER))).toMatchObject({
      permission: "read",
      inside: true,
      usage: null,
    });
    expect(await view(await as(OTHER))).toMatchObject({
      permission: "read",
      inside: false,
      usage: null,
    });
    expect(await view({})).toMatchObject({
      permission: "read",
      inside: false,
      usage: null,
    });
    // The payer's Tenant down: the view still answers, without usage.
    f.tenant.up = false;
    expect(await view(await as(OWNER))).toMatchObject({
      inside: true,
      usage: null,
    });
  });

  it("answers a reader who may not act forbidden, and a public repository to anyone", async () => {
    const f = fakes(new Map([[MEMBER, "read"]]));
    const { stub } = await repo("public", f);
    expect((await stub.fetch("https://repo/")).status).toBe(200);
    const edit = await stub.fetch("https://repo/", {
      method: "PATCH",
      headers: {
        ...(await as(MEMBER)),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ description: "mine now" }),
    });
    expect(edit.status).toBe(403);
    expect((await edit.json<Repo.Error>()).type).toBe("forbidden");
  });

  it("renames by claiming the name in the directory first, and refuses a name the owner already uses", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("private", f);
    const patch = async (
      headers: Record<string, string>,
      body: unknown,
    ): Promise<Response> =>
      stub.fetch("https://repo/", {
        method: "PATCH",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const renamed = await patch(await as(OWNER), { name: "tools" });
    expect(renamed.status).toBe(200);
    expect((await renamed.json<Repo.Val>()).name).toBe("tools");
    expect(f.calls).toEqual([`rename ${String(repoId)} tools`]);

    // Taken: refused before the row changes.
    const taken = await patch(await as(OWNER), { name: "taken" });
    expect(taken.status).toBe(422);
    expect((await taken.json<Repo.Error>()).type).toBe("validation");
    const view = await stub.fetch("https://repo/", {
      headers: await as(OWNER),
    });
    expect((await view.json<Repo.View>()).repo.name).toBe("tools");

    // No rename, no directory call.
    f.calls.length = 0;
    const described = await patch(await as(OWNER), {
      name: "tools",
      description: "Our tools",
    });
    expect(described.status).toBe(200);
    expect(f.calls).toEqual([]);

    // A description is at most 350 characters, as GitHub's: one more is refused, the row unchanged.
    expect(
      (await patch(await as(OWNER), { description: "d".repeat(350) })).status,
    ).toBe(200);
    const long = await patch(await as(OWNER), { description: "d".repeat(351) });
    expect(long.status).toBe(422);
    expect((await long.json<Repo.Error>()).type).toBe("validation");

    // Topics, as GitHub keeps them: lowercased, each once, in order; the whole list each time.
    const topical = await patch(await as(OWNER), {
      topics: ["Harbor", "tide-tables", "harbor", " berths "],
    });
    expect(topical.status).toBe(200);
    expect((await topical.json<Repo.Val>()).topics).toEqual([
      "harbor",
      "tide-tables",
      "berths",
    ]);
    // One GitHub wouldn't take, or a 21st, is refused and the list kept.
    for (const topics of [
      ["-harbor"],
      ["tide tables"],
      ["t".repeat(51)],
      Array.from({ length: 21 }, (_, i) => "t" + String(i)),
    ]) {
      const refused = await patch(await as(OWNER), { topics });
      expect(refused.status).toBe(422);
      expect((await refused.json<Repo.Error>()).type).toBe("validation");
    }
    const kept = await stub.fetch("https://repo/", {
      headers: await as(OWNER),
    });
    expect((await kept.json<Repo.View>()).repo.topics).toEqual([
      "harbor",
      "tide-tables",
      "berths",
    ]);
    // An empty list clears them.
    const cleared = await patch(await as(OWNER), { topics: [] });
    expect((await cleared.json<Repo.Val>()).topics).toEqual([]);
  });

  it("takes a front's edit on its caller's seal, and refuses a front's claim for another purpose", async () => {
    const f = fakes();
    const { stub } = await repo("private", f);
    const sealed = (await as(OWNER))["Authorization"]?.slice("Bearer ".length);
    const front = async (purpose: string): Promise<Record<string, string>> => ({
      Authorization:
        "Bearer " +
        (await testSeal({
          iss: "api",
          key: TEST_KEYS.apiPrivate,
          sub: { kind: "service", purpose, on: sealed ?? "" },
        })),
      "Content-Type": "application/json",
    });
    const edit = await stub.fetch("https://repo/", {
      method: "PATCH",
      headers: await front("collab"),
      body: JSON.stringify({ description: "from the web" }),
    });
    expect(edit.status).toBe(200);
    expect((await edit.json<Repo.Val>()).description).toBe("from the web");
    const other = await stub.fetch("https://repo/", {
      method: "PATCH",
      headers: await front("reads"),
      body: JSON.stringify({ description: "not this way" }),
    });
    expect(other.status).toBe(401);
    await other.text();
  });

  it("says when it was archived: kept by other edits, gone once unarchived, new when archived again (githost#395)", async () => {
    const f = fakes();
    const { stub } = await repo("private", f);
    const edit = async (change: object): Promise<number | null> => {
      const res = await stub.fetch("https://repo/", {
        method: "PATCH",
        headers: { ...(await as(OWNER)), "Content-Type": "application/json" },
        body: JSON.stringify(change),
      });
      expect(res.status).toBe(200);
      return (await res.json<Repo.Val>()).archivedAt;
    };
    expect(await edit({ description: "in use" })).toBeNull();
    const before = Date.now();
    const first = await edit({ settings: { archived: true } });
    expect(first).toBeGreaterThanOrEqual(before);
    await new Promise((r) => setTimeout(r, 5));
    expect(await edit({ description: "put down" })).toBe(first);
    expect(await edit({ settings: { archived: true } })).toBe(first);
    expect(await edit({ settings: { archived: false } })).toBeNull();
    expect(await edit({ settings: { archived: true } })).toBeGreaterThan(
      first ?? Infinity,
    );
  });

  it("refuses a seal addressed to another Worker", async () => {
    const f = fakes();
    const { stub } = await repo("private", f);
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: user(OWNER),
      aud: ["api"],
    });
    const wrong = await stub.fetch("https://repo/", {
      headers: { Authorization: "Bearer " + seal },
    });
    expect(wrong.status).toBe(401);
    await wrong.text();
  });

  it("keeps the acceptance battery's repositories private", async () => {
    const f = fakes(new Map([[OWNER, "admin"]]));
    const { stub } = await repo("private", f, 1);
    for (const visibility of ["public", "internal"]) {
      const res = await stub.fetch("https://repo/", {
        method: "PATCH",
        headers: { ...(await as(OWNER)), "Content-Type": "application/json" },
        body: JSON.stringify({ visibility }),
      });
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({
        message: "visibility: acceptance repositories are always private",
      });
    }
    const described = await stub.fetch("https://repo/", {
      method: "PATCH",
      headers: { ...(await as(OWNER)), "Content-Type": "application/json" },
      body: JSON.stringify({ description: "still private" }),
    });
    expect(described.status).toBe(200);
    await described.text();
    // Nor can they be deleted, by any admin.
    const deleted = await stub.fetch("https://repo/", {
      method: "DELETE",
      headers: await as(OWNER),
    });
    expect(deleted.status).toBe(422);
    expect(await deleted.json()).toMatchObject({
      message: "repository: acceptance repositories can't be deleted",
    });
  });

  it("sets the default branch only to a branch that exists", async () => {
    const f = fakes(new Map([[OWNER, "admin"]]));
    const { stub } = await repo("private", f);
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        RefsSql.apply(
          state.storage.sql,
          [{ name: "refs/heads/next", old: ZERO, new: "a".repeat(40) }],
          {
            act: Acts.nobody,
            reason: "push",
            session: null,
          },
          Date.now(),
          false,
        );
      },
    );
    const patch = async (defaultBranch: string) => {
      const res = await stub.fetch("https://repo/", {
        method: "PATCH",
        headers: { ...(await as(OWNER)), "Content-Type": "application/json" },
        body: JSON.stringify({ defaultBranch }),
      });
      return {
        status: res.status,
        body: await res.json<{ message?: string; defaultBranch?: string }>(),
      };
    };
    for (const missing of ["nowhere", "refs/heads/next"]) {
      const r = await patch(missing);
      expect(r.status).toBe(422);
      expect(r.body.message).toBe(
        `default_branch: ${missing} is not a branch of this repository`,
      );
    }
    // Its front page is another's then, worked out ahead of whoever opens it (code-front.ts).
    const fronts = () =>
      runInDurableObject(stub, (_, state) =>
        state.storage.sql
          .exec("DELETE FROM actor_queue WHERE type = 'code/front' RETURNING 1")
          .toArray(),
      );
    await fronts();
    const ok = await patch("next");
    expect(ok.status).toBe(200);
    expect(ok.body.defaultBranch).toBe("next");
    expect(await fronts()).toHaveLength(1);
  });

  it("purges the beacon once a public repository stops being public, and for nothing else", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("public", f);
    const edit = async (body: Repo.Edit): Promise<void> => {
      const res = await stub.fetch("https://repo/", {
        method: "PATCH",
        headers: {
          ...(await as(OWNER)),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
    };
    // Still public (a description, a rename): no cache holds anything a stranger may not read.
    await edit({ description: "the same" });
    await edit({ name: "renamed" });
    await drain(stub);
    expect(f.beacon.purged).toEqual([]);
    // Private: purged once, after the change committed.
    await edit({ visibility: "private" });
    await drain(stub);
    expect(f.beacon.purged).toEqual([repoId]);
    // Public again needs none: "not public" is never kept.
    await edit({ visibility: "public" });
    await drain(stub);
    expect(f.beacon.purged).toEqual([repoId]);

    // Deleted while public: purged. Deleted while private: nothing to purge.
    const shown = await repo("public", f);
    const hidden = await repo("private", f);
    for (const r of [shown, hidden]) {
      const del = await r.stub.fetch("https://repo/", {
        method: "DELETE",
        headers: await as(OWNER),
      });
      expect(del.status).toBe(204);
      await drain(r.stub);
    }
    expect(f.beacon.purged).toEqual([repoId, shown.repoId]);
  });

  it("tells the owner's Tenant before it answers, when some who could read it no longer may", async () => {
    // Each listing and search asks the Tenant who may read a repository: it has the change at once,
    // with no alarm run, so nobody's next search finds what was just hidden from them. Strangers
    // lose a public one; an organization's members who aren't collaborators, an internal one.
    const madePrivate = (e: Told) =>
      e.type === "repo/visibility" && e.visibility === "private";
    const wikiOff = (e: Told) => e.type === "repo/facts" && e.hasWiki === false;
    const statusesOff = (e: Told) =>
      e.type === "repo/facts" && e.publicStatuses === false;
    const deleted = (e: Told) => e.type === "repo/deleted";
    const hides: (readonly [
      Repo.Visibility,
      string,
      object | undefined,
      (e: Told) => boolean,
    ])[] = [
      ["public", "PATCH", { visibility: "private" }, madePrivate],
      ["internal", "PATCH", { visibility: "private" }, madePrivate],
      ["public", "PATCH", { settings: { hasWiki: false } }, wikiOff],
      ["internal", "PATCH", { settings: { hasWiki: false } }, wikiOff],
      ["public", "PATCH", { settings: { publicStatuses: false } }, statusesOff],
      ["public", "DELETE", undefined, deleted],
      ["private", "DELETE", undefined, deleted],
    ];
    for (const [visibility, method, body, told] of hides) {
      const f = fakes();
      const { stub } = await repo(visibility, f);
      if (told === statusesOff)
        await stub.fetch("https://repo/", {
          method: "PATCH",
          headers: { ...(await as(OWNER)), "Content-Type": "application/json" },
          body: JSON.stringify({ settings: { publicStatuses: true } }),
        });
      await drain(stub);
      f.sent.length = 0;
      const res = await stub.fetch("https://repo/", {
        method,
        headers: { ...(await as(OWNER)), "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect(res.ok).toBe(true);
      expect((f.sent as readonly Told[]).some(told)).toBe(true);
    }

    // An edit that hides nothing waits for the alarm, as before.
    const f = fakes();
    const { stub } = await repo("public", f);
    await drain(stub);
    f.sent.length = 0;
    const res = await stub.fetch("https://repo/", {
      method: "PATCH",
      headers: { ...(await as(OWNER)), "Content-Type": "application/json" },
      body: JSON.stringify({ description: "still public" }),
    });
    expect(res.status).toBe(200);
    expect(f.sent).toEqual([]);

    // Behind its fan-out by more than the few rows the edit reads (TELL_ROWS), the edit reads no
    // more: the Tenant is sent what came first, and the fan-out sends the rest.
    const busy = await repo("public", f);
    await drain(busy.stub);
    for (let i = 0; i < 12; i += 1)
      await busy.stub.fetch("https://repo/", {
        method: "PATCH",
        headers: { ...(await as(OWNER)), "Content-Type": "application/json" },
        body: JSON.stringify({ description: "edit " + String(i) }),
      });
    f.sent.length = 0;
    const late = await busy.stub.fetch("https://repo/", {
      method: "PATCH",
      headers: { ...(await as(OWNER)), "Content-Type": "application/json" },
      body: JSON.stringify({ visibility: "private" }),
    });
    expect(late.status).toBe(200);
    expect((f.sent as readonly Told[]).some(madePrivate)).toBe(false);
    await drain(busy.stub);
    expect((f.sent as readonly Told[]).some(madePrivate)).toBe(true);
    f.sent.length = 0;

    // A Tenant that can't be reached doesn't fail the edit: the fan-out sends it once it's back.
    f.tenant.up = false;
    const hidden = await stub.fetch("https://repo/", {
      method: "PATCH",
      headers: { ...(await as(OWNER)), "Content-Type": "application/json" },
      body: JSON.stringify({ visibility: "private" }),
    });
    expect(hidden.status).toBe(200);
    expect(f.sent).toEqual([]);
    f.tenant.up = true;
    await drain(stub);
    expect(
      (f.sent as readonly Told[]).some(
        (e) => e.type === "repo/visibility" && e.visibility === "private",
      ),
    ).toBe(true);
  });

  it("purges the beacon of its wiki too, when it's made private, deleted, or has its wiki turned off", async () => {
    const changes: (readonly [string, string | undefined, boolean])[] = [
      ["PATCH", JSON.stringify({ visibility: "private" }), true],
      ["DELETE", undefined, true],
      ["PATCH", JSON.stringify({ settings: { hasWiki: false } }), false],
    ];
    for (const [method, body, own] of changes) {
      const f = fakes();
      const { stub, repoId } = await repo("public", f);
      await runInDurableObject(
        stub,
        (instance: RepoDomain, state: DurableObjectState) => {
          state.storage.sql.exec("UPDATE repo SET wiki_id = 4242");
          // The context carries the ports it was built with: rebuilt on the next call.
          instance.context = undefined;
          instance.ports = {
            ...f.ports,
            wikis: {
              construct: () => Promise.reject(new Error("unused")),
              state: () => Promise.reject(new Error("unused")),
              sync: () => Promise.resolve(),
              purge: () => Promise.reject(new Error("unused")),
              share: () => Promise.reject(new Error("unused")),
            },
          };
        },
      );
      const res = await stub.fetch("https://repo/", {
        method,
        headers: { ...(await as(OWNER)), "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body }),
      });
      expect(res.ok).toBe(true);
      await drain(stub);
      expect(f.beacon.purged).toEqual(own ? [repoId, 4242] : [4242]);
    }
  });

  it("ends a removal's hold when it's made private, transferred or deleted, so the queue tells everyone at once", async () => {
    const owner = await as(OWNER);
    const retire = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { kind: "service", purpose: "retire", for: OWNER },
    });
    const transfer: Repo.Transfer = {
      from: OWNER,
      to: 88,
      toTenant: OWNER,
      reason: "retire",
    };
    const changes: (readonly [
      string,
      string,
      Record<string, string>,
      string | undefined,
      boolean,
    ])[] = [
      ["PATCH", "/", owner, JSON.stringify({ visibility: "private" }), true],
      ["DELETE", "/", owner, undefined, true],
      // A public repository stays public where it goes: nothing to purge.
      [
        "POST",
        "/transfer",
        { Authorization: "Bearer " + retire },
        JSON.stringify(transfer),
        false,
      ],
    ];
    for (const [method, path, headers, body, purges] of changes) {
      const f = fakes();
      const { stub, repoId } = await repo("public", f);
      // A rewrite under way, which the hold waits for: without one the next request ends it.
      const until = await runInDurableObject(
        stub,
        (_i: RepoDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          const now = Date.now();
          const key = `r${String(repoId)}/new.pack`;
          PacksSql.setCollect(sql, {
            pick: `r${String(repoId)}/old.pack`,
            key,
            extras: [],
            older: [],
          });
          PacksSql.insertJob(sql, {
            jobId: crypto.randomUUID(),
            kind: "rewrite",
            inputs: [],
            outputKey: key,
            startedAt: now,
            deadline: now + 3_600_000,
            reach: null,
          });
          SwapHold.begin(sql, now);
          return SwapHold.until(sql, now);
        },
      );
      expect(until).toBeGreaterThan(Date.now());
      const res = await stub.fetch("https://repo" + path, {
        method,
        headers: { ...headers, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body }),
      });
      expect(res.ok).toBe(true);
      await runInDurableObject(
        stub,
        (_i: RepoDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          const now = Date.now();
          expect(SwapHold.until(sql, now), "over").toBeUndefined();
          expect(
            SwapHold.begin(sql, now + SwapHold.GIVE_WAY_MS - 5_000),
            "and none until the queue has told of it",
          ).toBe(false);
        },
      );
      await drain(stub);
      expect(f.beacon.purged).toEqual(purges ? [repoId] : []);
    }
  });

  it("retries a refused purge, and stops once the beacon's max-age has done its work", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("public", f);
    f.beacon.ok = false;
    const res = await stub.fetch("https://repo/", {
      method: "PATCH",
      headers: { ...(await as(OWNER)), "Content-Type": "application/json" },
      body: JSON.stringify({ visibility: "private" }),
    });
    expect(res.status).toBe(200);
    const pending = (): Promise<string[]> =>
      runInDurableObject(stub, (_i: RepoDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'repo/beacon-purge'",
          )
          .toArray()
          .map((r) => r.payload),
      );
    // One pass: the purge made due now, the alarm run once.
    const once = (): Promise<void> =>
      runInDurableObject(
        stub,
        async (instance: RepoDomain, state: DurableObjectState) => {
          state.storage.sql.exec(
            "UPDATE actor_queue SET scheduled = 0, heldUntil = NULL WHERE type = 'repo/beacon-purge'",
          );
          await instance.alarm();
        },
      );
    // Refused: tried, and rescheduled with its next attempt.
    await once();
    expect(f.beacon.purged).toEqual([repoId]);
    const [first] = await pending();
    expect(JSON.parse(first ?? "{}")).toMatchObject({ attempt: 1 });
    await once();
    expect(f.beacon.purged).toEqual([repoId, repoId]);
    expect(await pending()).toHaveLength(1);
    // Made a minute ago: every kept "public" has expired, so the next refusal is the last.
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE actor_queue SET payload = json_set(payload, '$.since', 0) WHERE type = 'repo/beacon-purge'",
        );
      },
    );
    await once();
    expect(f.beacon.purged).toHaveLength(3);
    expect(await pending()).toEqual([]);
  });

  it("deletes into the window: 204 at once, not-found after, the name held, nothing wiped", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("private", f);
    f.tenant.up = false;
    const before = Date.now();
    const del = await stub.fetch("https://repo/", {
      method: "DELETE",
      headers: await as(OWNER),
    });
    expect(del.status).toBe(204);
    expect(
      (await stub.fetch("https://repo/", { headers: await as(OWNER) })).status,
    ).toBe(404);
    // The saga marks the directory first, then waits: the Tenant hasn't acked the deleted event.
    await drain(stub);
    // The directory learns who deleted it: the restore page names them.
    expect(f.calls).toEqual([
      `markDeleted ${String(repoId)} by ${String(OWNER)}`,
    ]);
    f.tenant.up = true;
    await drain(stub);
    expect(f.calls).toEqual([
      `markDeleted ${String(repoId)} by ${String(OWNER)}`,
      expect.stringMatching(new RegExp(`^settle delete:${String(repoId)}:`)),
    ]);
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        expect(
          sql.exec<{ state: string }>("SELECT state FROM repo").one().state,
        ).toBe("deleted");
        const purge = sql
          .exec<{ scheduled: number }>(
            "SELECT scheduled FROM actor_queue WHERE type = 'repo/purge'",
          )
          .one();
        expect(purge.scheduled).toBeGreaterThanOrEqual(
          before + RESTORE_WINDOW_MS,
        );
        // What the Tenant was told: out of the listing, not removed.
        const sent = f.sent.map((e) => e.type);
        expect(sent).toContain("repo/deleted");
        expect(sent).not.toContain("repo/removed");
      },
    );
  });

  it("restores within the window, as itself: the payer reserves, the directory row comes back, its packs kept", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("private", f);
    storePacks(f, repoId);
    const restore = async (id: number | null): Promise<Response> =>
      stub.fetch("https://repo/restore", {
        method: "POST",
        headers: await as(id),
      });
    expect((await restore(OWNER)).status).toBe(409);
    await stub.fetch("https://repo/", {
      method: "DELETE",
      headers: await as(OWNER),
    });
    // Still settling: the window's parts haven't run.
    expect((await restore(OWNER)).status).toBe(409);
    await drain(stub);
    expect((await restore(OTHER)).status).toBe(404);
    f.tenant.full = true;
    const refused = await restore(OWNER);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ type: "over-limit" });
    f.tenant.full = false;
    const back = await restore(OWNER);
    expect(back.status).toBe(200);
    expect(await back.json<Repo.Val>()).toMatchObject({
      repoId,
      state: "live",
    });
    // Before the 200, not on the alarm (githost#706): the directory finds it by name again, and its
    // owner's Tenant, which answers who may read it, has it listed.
    expect(f.calls.at(-1)).toBe(`restore ${String(repoId)}`);
    expect(f.sent.findLast((e) => e.type === "repo/created")).toBeDefined();
    await drain(stub);
    // The queue's repo/restore finds it relisted, and only settles.
    expect(
      f.calls.filter((c) => c === `restore ${String(repoId)}`),
    ).toHaveLength(1);
    expect(f.calls.slice(-2)).toEqual([
      `restore ${String(repoId)}`,
      "settle res-1",
    ]);
    expect(
      (await stub.fetch("https://repo/", { headers: await as(OWNER) })).status,
    ).toBe(200);
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const created = f.sent.findLast((e) => e.type === "repo/created");
        const row = sql
          .exec<{ createdAt: number }>(
            "SELECT created_at AS createdAt FROM repo",
          )
          .one();
        expect(created?.createdAt).toBe(row.createdAt);
        // The old window's purge finds the deletion gone and does nothing.
        sql.exec("UPDATE actor_queue SET scheduled = 0");
      },
    );
    await drain(stub);
    expect(
      (await stub.fetch("https://repo/", { headers: await as(OWNER) })).status,
    ).toBe(200);
    // The purge's parts never ran, before the restore or after the old window's end: the name was
    // never released nor the listing dropped, and part 5, which releases the packs, starts only
    // once a purge does (purgedAt), so a restorable repository's packs are never listed to delete.
    expect(f.calls.filter((c) => /^(release|unlist) /.test(c))).toEqual([]);
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        expect(sql.exec("SELECT * FROM repo_deletion").toArray()).toEqual([]);
        expect(
          sql.exec<{ state: string }>("SELECT state FROM repo").one().state,
        ).toBe("live");
      },
    );
    // The packs were never listed for deletion: only a purge does that, and none began.
    expect(f.packCalls).toEqual([]);
    expect(f.stored.size).toBe(6);
  });

  it("lets whoever deleted it restore it while they could still delete it, and tells nobody else it's there", async () => {
    const [ANOTHER, AGENT] = [44, 2 ** 30 + 5];
    const roles = new Map<number, Reach.RoleAnswer["role"]>([
      [OTHER, "admin"],
      [ANOTHER, "admin"],
      [AGENT, "admin"],
    ]);
    // What an id nothing has answers: every refusal below is the same.
    const missing = await (
      env.RepoDomain.getByName("r987655") as DurableObjectStub<RepoDomain>
    ).fetch("https://repo/restore", {
      method: "POST",
      headers: await as(OTHER),
    });
    const NOTHING = { status: 404, body: await missing.json() };
    const agent = async (
      grantVersion: number,
      token: Principal["token"] = null,
    ): Promise<Record<string, string>> => ({
      Authorization:
        "Bearer " +
        (await testSeal({
          iss: "auth",
          key: TEST_KEYS.authPrivate,
          sub: {
            ...user(AGENT),
            kind: "agent",
            owner: OTHER,
            chain: [OTHER],
            grantVersion,
            token,
            credential: { kind: "token", id: "t1", expiresAt: null },
          },
        })),
    });
    for (const [deleter, others] of [
      [await as(OTHER), [await as(ANOTHER), await agent(0)]],
      // An agent, and the person it answers to, who didn't delete it.
      [await agent(0), [await as(ANOTHER), await as(OTHER)]],
    ] as const) {
      const f = fakes(roles);
      const { stub } = await repo("private", f);
      const restore = async (
        headers: Record<string, string>,
      ): Promise<{ status: number; body: unknown }> => {
        const res = await stub.fetch("https://repo/restore", {
          method: "POST",
          headers,
        });
        return { status: res.status, body: await res.json() };
      };
      const gone = await stub.fetch("https://repo/", {
        method: "DELETE",
        headers: deleter,
      });
      expect(gone.status).toBe(204);
      // While it settles too: only who may restore it hears that it's there.
      for (const other of others) expect(await restore(other)).toEqual(NOTHING);
      expect((await restore(deleter)).status).toBe(409);
      await drain(stub);
      for (const other of others) expect(await restore(other)).toEqual(NOTHING);
      // No longer its administrator, they're anyone else.
      for (const lowered of ["maintain", null] as const) {
        for (const id of [OTHER, AGENT]) roles.set(id, lowered);
        expect(await restore(deleter)).toEqual(NOTHING);
      }
      for (const id of [OTHER, AGENT]) roles.set(id, "admin");
      // Deleting it for good stays its owner's.
      const purge = await stub.fetch("https://repo/purge", {
        method: "POST",
        headers: deleter,
      });
      expect(purge.status).toBe(403);
      expect(await restore(deleter)).toMatchObject({
        status: 200,
        body: { state: "live" },
      });
    }
  });

  it("ends a purged repository's open imports: an upload aborted, a completed object deleted", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("private", f);
    const prefix = `tmp/imports/r${String(repoId)}/`;
    const open = await env.packs.createMultipartUpload(prefix + "open");
    await env.packs.put(prefix + "done", "PACK");
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "INSERT INTO imports (import_id, upload_id, object_key, until, size) VALUES (?, ?, ?, ?, NULL), (?, ?, ?, ?, 4)",
          "open",
          open.uploadId,
          prefix + "open",
          Date.now() + 86_400_000,
          "done",
          "unused",
          prefix + "done",
          Date.now() + 86_400_000,
        );
      },
    );
    await stub.fetch("https://repo/", {
      method: "DELETE",
      headers: await as(OWNER),
    });
    await drain(stub);
    expect(
      (
        await stub.fetch("https://repo/purge", {
          method: "POST",
          headers: await as(OWNER),
        })
      ).status,
    ).toBe(202);
    await drain(stub);
    expect(await env.packs.head(prefix + "done")).toBeNull();
    const aborted = await env.packs
      .resumeMultipartUpload(prefix + "open", open.uploadId)
      .uploadPart(1, "x")
      .then(
        () => false,
        () => true,
      );
    expect(aborted).toBe(true);
  });

  it("deletes a purged repository's images, release files and CI objects, and nobody else's", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("private", f);
    const id = String(repoId);
    const own = [
      ...Array.from({ length: 3 }, (_, i) => `images/${id}/i${String(i)}`),
      `releases/${id}/7`,
      `ci/r${id}/logs/1/parts/0`,
      `ci/r${id}/caches/k`,
    ];
    const others = [
      `images/${id}0/i`,
      `releases/${id}0/7`,
      `ci/r${id}0/logs/1`,
    ];
    for (const key of [...own, ...others]) await env.packs.put(key, "x");
    await stub.fetch("https://repo/", {
      method: "DELETE",
      headers: await as(OWNER),
    });
    await drain(stub);
    // Restorable through the window: nothing goes yet, as its packs don't.
    for (const key of own)
      expect(await env.packs.head(key), key).not.toBeNull();
    expect(
      (
        await stub.fetch("https://repo/purge", {
          method: "POST",
          headers: await as(OWNER),
        })
      ).status,
    ).toBe(202);
    await drain(stub);
    for (const key of own) expect(await env.packs.head(key), key).toBeNull();
    for (const key of others)
      expect(await env.packs.head(key), key).not.toBeNull();
  });

  it("is deleted for good only by an owner themselves: never an admin, an agent or a fine-grained token", async () => {
    const ADMIN = 41;
    const ORG_OWNER = 42;
    const AGENT = 43;
    const f = fakes(
      new Map([
        [ADMIN, "admin"],
        [ORG_OWNER, "admin"],
        [AGENT, "admin"],
      ]),
    );
    f.tenant.owners.add(ORG_OWNER);
    const { stub } = await repo("private", f);
    await stub.fetch("https://repo/", {
      method: "DELETE",
      headers: await as(OWNER),
    });
    await drain(stub);
    const purge = async (
      sub: Principal,
    ): Promise<{ status: number; type?: string | undefined }> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub,
      });
      const r = await stub.fetch("https://repo/purge", {
        method: "POST",
        headers: { Authorization: "Bearer " + seal },
      });
      return r.status === 202
        ? { status: 202 }
        : {
            status: r.status,
            type: (await r.json<{ type: string }>()).type,
          };
    };
    // A fine-grained token keeps to what it names, however wide.
    expect(
      await purge({
        ...user(OWNER),
        token: {
          id: "t1",
          scopes: { administration: "write", contents: "write" },
          repos: "all",
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
        credential: { kind: "token", id: "t1", expiresAt: null },
      }),
    ).toMatchObject({ status: 403 });
    // A deleted repository is its owner's people's alone (can.ts factsOf): a collaborator, even an
    // admin, and its owner's own agent, with every right its owner could give it, don't reach it.
    expect(await purge(user(ADMIN))).toMatchObject({ status: 404 });
    expect(await purge(user(OTHER))).toMatchObject({ status: 404 });
    expect(
      await purge({
        ...user(AGENT),
        kind: "agent",
        owner: OWNER,
        chain: [OWNER],
        grantVersion: 0,
        credential: { kind: "token", id: "t2", expiresAt: null },
      }),
    ).toMatchObject({ status: 404 });
    // An owner of its organization on their full-access token is them.
    expect(
      await purge({
        ...user(ORG_OWNER),
        credential: { kind: "token", id: "t3", expiresAt: null },
      }),
    ).toEqual({ status: 202 });
  });

  it("is deleted for good by an owner in an app they connected, which is them (githost#583)", async () => {
    const { stub } = await repo("private", fakes());
    await stub.fetch("https://repo/", {
      method: "DELETE",
      headers: await as(OWNER),
    });
    await drain(stub);
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { ...user(OWNER), credential: { kind: "connector", app: "app" } },
    });
    const r = await stub.fetch("https://repo/purge", {
      method: "POST",
      headers: { Authorization: "Bearer " + seal },
    });
    expect(r.status).toBe(202);
  });

  it("purges by its owner, or at the window's end, freeing the name and wiping the object", async () => {
    for (const how of ["admin", "window"] as const) {
      const f = fakes();
      const { stub, repoId } = await repo("private", f);
      storePacks(f, repoId);
      // A flight's parts, and another repository's.
      f.stored.add(`flights/r${String(repoId)}/f1/0`);
      f.stored.add(`flights/r${String(repoId)}/f1/1`);
      f.stored.add("flights/r999999/f2/0");
      const purge = (headers: Record<string, string>): Promise<Response> =>
        stub.fetch("https://repo/purge", { method: "POST", headers });
      expect((await purge(await as(OWNER))).status).toBe(409);
      await stub.fetch("https://repo/", {
        method: "DELETE",
        headers: await as(OWNER),
      });
      await drain(stub);
      if (how === "admin") {
        expect((await purge(await as(OTHER))).status).toBe(404);
        expect((await purge(await as(OWNER))).status).toBe(202);
      } else
        await runInDurableObject(
          stub,
          (_instance: RepoDomain, state: DurableObjectState) => {
            state.storage.sql.exec(
              "UPDATE repo_deletion SET restorable_until = 0",
            );
            state.storage.sql.exec(
              "UPDATE actor_queue SET scheduled = 0 WHERE type = 'repo/purge'",
            );
          },
        );
      await drain(stub);
      expect(f.calls.slice(-3), how).toEqual([
        "settle gone",
        `unlist ${String(repoId)}`,
        `release ${String(repoId)}`,
      ]);
      // The name is free at once; the packs wait out the grace (a fetch planned before the purge
      // may still be reading them), then go a page a step. Another repository's stay.
      expect(f.packCalls, how).toEqual([]);
      expect(f.stored.size, how).toBe(9);
      await runInDurableObject(
        stub,
        (_instance: RepoDomain, state: DurableObjectState) => {
          state.storage.sql.exec(
            "UPDATE repo_deletion SET purged_at = purged_at - ?",
            PacksActor.PURGE_GRACE_MS,
          );
        },
      );
      await drain(stub);
      expect([...f.stored], how).toEqual([
        "r999999/other.pack",
        "search/r999999/1-b.seg",
        "flights/r999999/f2/0",
      ]);
      expect(f.packCalls, how).toEqual([
        "list search",
        "delete",
        "list search",
        "list flights",
        "delete",
        "list flights",
        "list",
        "delete",
        "list",
        "delete",
        "list",
      ]);
      await runInDurableObject(
        stub,
        (_instance: RepoDomain, state: DurableObjectState) => {
          expect(
            state.storage.sql
              .exec("SELECT name FROM sqlite_master WHERE name = 'repo'")
              .toArray(),
          ).toEqual([]);
        },
      );
      expect(
        (
          await stub.fetch("https://repo/restore", {
            method: "POST",
            headers: await as(OWNER),
          })
        ).status,
      ).toBe(404);
    }
  });

  it("tells the site administrators once a purge has waited a day, and again each week it goes on waiting", async () => {
    const f = fakes();
    const { stub } = await repo("private", f);
    await stub.fetch("https://repo/", {
      method: "DELETE",
      headers: await as(OWNER),
    });
    await drain(stub);
    const purge = await stub.fetch("https://repo/purge", {
      method: "POST",
      headers: await as(OWNER),
    });
    expect(purge.status).toBe(202);
    const DAY = 24 * 3600_000;
    /** One look at a purge begun `days` ago, with a copy of its audit log still to send: what it told, and when it looks next. */
    const look = (
      days: number,
    ): Promise<{ readonly titles: string[]; readonly next: number }> =>
      runInDurableObject(
        stub,
        async (instance: RepoDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          sql.exec("DELETE FROM actor_queue");
          const now = Date.now();
          sql.exec(
            "UPDATE repo_deletion SET purged_at = ?, purge_drained = 1",
            now - Math.round(days * DAY),
          );
          QueueSql.forgetAll();
          const context = instance.initContext(reads(env.directory));
          if (context === undefined) throw new Error("no repository");
          const inbox = () =>
            ReplicationOps.pending(context)
              .filter((r) => r.dest === "inbox:71")
              .map((r) => r.event);
          const before = inbox();
          await RepoActor.receive({ context }, { type: "repo/delete" });
          return {
            titles: inbox()
              .slice(before.length)
              .map((e) => {
                const told = JSON.parse(e) as {
                  delivery: { subject: { title: string } };
                };
                return told.delivery.subject.title;
              }),
            next:
              (sql
                .exec<{ scheduled: number }>(
                  "SELECT scheduled FROM actor_queue WHERE type = 'repo/delete'",
                )
                .toArray()[0]?.scheduled ?? now) - now,
          };
        },
      );
    await runInDurableObject(stub, (_i, state: DurableObjectState) => {
      state.storage.sql.exec(
        "INSERT OR IGNORE INTO audit_out (seq, home) SELECT MAX(seq), 11 FROM audit_log",
      );
    });
    // A tenth of how long it has waited, in whole milliseconds, though the wait isn't a multiple of ten.
    const early = await look(864_005 / DAY);
    expect(early.titles).toEqual([]);
    expect(early.next).toBeGreaterThanOrEqual(86_400);
    expect(early.next).toBeLessThan(90_000);
    expect(await look(0.5)).toMatchObject({ titles: [] });
    const day = await look(1);
    expect(day.titles).toEqual([
      expect.stringMatching(
        /^acme\/.+ \(repository \d+\) still isn't deleted for good after a day: githost is still saving its audit log to acme's account\.$/,
      ),
    ]);
    // Waiting this long, it looks once an hour, not each 5 seconds.
    expect(day.next).toBeGreaterThan(3500_000);
    expect((await look(3)).titles).toEqual([]);
    await runInDurableObject(stub, (_i, state: DurableObjectState) => {
      state.storage.sql.exec(
        "UPDATE repo_deletion SET told_at = told_at - ?",
        7 * DAY,
      );
    });
    expect((await look(8)).titles).toEqual([
      expect.stringContaining("after 8 days"),
    ]);
    // The copy arrives. The same line says it's done, and the object goes only once that's delivered.
    await runInDurableObject(stub, (_i, state: DurableObjectState) => {
      state.storage.sql.exec("DELETE FROM audit_out");
    });
    const made = (): Promise<boolean> =>
      runInDurableObject(
        stub,
        (_i, state: DurableObjectState) =>
          state.storage.sql
            .exec("SELECT 1 FROM sqlite_master WHERE name = 'repo_deletion'")
            .toArray().length > 0,
      );
    let last: string[] = [];
    for (let i = 0; i < 12 && last.length === 0; i++)
      last = (await look(8)).titles;
    expect(last).toEqual([
      expect.stringMatching(
        / \(repository \d+\) has now been deleted for good\.$/,
      ),
    ]);
    expect(await made()).toBe(true);
    const done = await runInDurableObject(stub, (instance: RepoDomain) => {
      const context = instance.initContext(reads(env.directory));
      if (context === undefined) throw new Error("no repository");
      const before = RepoActor.deletionDone(context);
      ReplicationOps.forgetPending(context);
      return [before, RepoActor.deletionDone(context)];
    });
    expect(done).toEqual([false, true]);
  });

  it("keeps its packs and its storage while it's still telling its pulls' bases, though that's held", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("private", f);
    storePacks(f, repoId);
    await stub.fetch("https://repo/", {
      method: "DELETE",
      headers: await as(OWNER),
    });
    await drain(stub);
    expect(
      (
        await stub.fetch("https://repo/purge", {
          method: "POST",
          headers: await as(OWNER),
        })
      ).status,
    ).toBe(202);
    await drain(stub);
    // Past the grace, with a forks/head-gone held, as after its receiver threw: the purge waits.
    const tables = (): Promise<number> =>
      runInDurableObject(
        stub,
        (_instance: RepoDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec("SELECT name FROM sqlite_master WHERE name = 'repo'")
            .toArray().length,
      );
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        sql.exec(
          "UPDATE repo_deletion SET purged_at = purged_at - ?",
          PacksActor.PURGE_GRACE_MS,
        );
        QueueSql.enqueue(
          sql,
          { type: "forks/head-gone", cursor: 0, by: null, seq: 0 },
          { priority: Queue.PRIORITY_BACKGROUND, scheduled: 0 },
        );
        sql.exec(
          "UPDATE actor_queue SET attempts = 3, heldUntil = ? WHERE type = 'forks/head-gone'",
          Date.now() + 6 * 3_600_000,
        );
        // Held behind the queue's back: what the object holds of its lanes in memory is read again.
        QueueSql.forgetAll();
      },
    );
    for (let i = 0; i < 3; i++)
      await runInDurableObject(
        stub,
        async (instance: RepoDomain, state: DurableObjectState) => {
          state.storage.sql.exec(
            "UPDATE actor_queue SET scheduled = 0 WHERE type = 'repo/delete'",
          );
          await instance.alarm();
        },
      );
    expect(f.stored.size).toBe(6);
    expect(await tables()).toBe(1);
    // Told (or dropped), it goes on.
    await drain(stub);
    expect([...f.stored]).toEqual([
      "r999999/other.pack",
      "search/r999999/1-b.seg",
    ]);
    expect(await tables()).toBe(0);
  });

  it("hands an agent's repository back within one payer: the directory moves it, a taken name changes nothing", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("public", f);
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { kind: "service", purpose: "retire", for: OWNER },
    });
    const transfer = (body: Repo.Transfer, by = seal) =>
      stub.fetch("https://repo/transfer", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + by,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const owner = () =>
      runInDurableObject(
        stub,
        (_i: RepoDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ o: number }>("SELECT owner_id AS o FROM repo")
            .one().o,
      );
    const handed = await transfer({
      from: OWNER,
      to: 88,
      toTenant: OWNER,
      reason: "retire",
    });
    expect(handed.status).toBe(200);
    expect((await handed.json<Repo.Val>()).ownerId).toBe(88);
    await drain(stub);
    // Moved before the owner changed, then relisted at the owner the object holds; one payer
    // settles nothing.
    const moves = f.calls.filter((c) => c.startsWith("move "));
    expect(moves).toEqual([
      `move ${String(repoId)} 88 ${String(OWNER)}`,
      `move ${String(repoId)} 88 ${String(OWNER)}`,
    ]);
    expect(f.calls.filter((c) => c.startsWith("settle transfer"))).toEqual([]);
    // The new owner moves it on, to one who has a repository by this name.
    const front = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: user(88),
    });
    const taken = await transfer(
      {
        from: 88,
        to: TAKEN_OWNER,
        toTenant: TAKEN_OWNER,
        reason: "user",
      },
      front,
    );
    expect(taken.status).toBe(409);
    expect(await taken.json()).toMatchObject({
      type: "conflict",
      message: "the new owner already has a repository named web",
    });
    expect(await owner()).toBe(88);
  });

  it("recovered to before it changed hands, isn't its old owner's again", async () => {
    const f = fakes();
    const { stub } = await repo("private", f);
    const seen = async (id: number): Promise<number> => {
      const response = await stub.fetch("https://repo/", {
        headers: {
          Authorization:
            "Bearer " +
            (await testSeal({
              iss: "auth",
              key: TEST_KEYS.authPrivate,
              sub: user(id),
            })),
        },
      });
      await response.text();
      return response.status;
    };
    type Row = { owner: number; tenant: number; generation: number };
    const row = (): Promise<Row> =>
      runInDurableObject(stub, (_i: RepoDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<Row>(
            "SELECT owner_id AS owner, tenant_id AS tenant, generation FROM repo",
          )
          .one(),
      );
    const before = await row();
    expect([await seen(OWNER), await seen(88)]).toEqual([200, 404]);
    const moved = await stub.fetch("https://repo/transfer", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " +
          (await testSeal({
            iss: "auth",
            key: TEST_KEYS.authPrivate,
            sub: { kind: "service", purpose: "retire", for: OWNER },
          })),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: OWNER,
        to: 88,
        toTenant: 88,
        reason: "retire",
      } satisfies Repo.Transfer),
    });
    expect(moved.status).toBe(200);
    // Its owner's lists are told of its issues and pulls again, which left them with its old epoch.
    expect(
      await runInDurableObject(stub, (_i: RepoDomain, state) =>
        state.storage.sql
          .exec("SELECT 1 FROM actor_queue WHERE type = 'replication/retell'")
          .toArray(),
      ),
    ).toHaveLength(1);
    await drain(stub);
    expect([await seen(OWNER), await seen(88)]).toEqual([404, 200]);
    // Asked for a moment before it, the repository refuses, with nothing changed.
    const back = async (at: number): Promise<[number, string]> => {
      const response = await stub.fetch("https://repo/pitr", {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " +
            (await testSeal({
              iss: "api",
              key: TEST_KEYS.apiPrivate,
              sub: { kind: "service", purpose: "admin", for: 1 },
            })),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ at }),
      });
      return [response.status, await response.text()];
    };
    expect(await back(Date.now() - 60_000)).toEqual([
      422,
      expect.stringContaining("changed hands"),
    ]);
    // After it, only the storage has a say (workerd keeps no history).
    expect(await back(Date.now() + 1)).toEqual([
      422,
      expect.not.stringContaining("changed hands"),
    ]);
    // Gone back all the same, it says so to whoever recovered it, who undoes it.
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        // A recovery is no act here, so there's none for the audit log to name.
        state.storage.sql.exec("DROP TRIGGER audit_repo_owner");
        state.storage.sql.exec(
          "UPDATE repo SET owner_id = ?, tenant_id = ?, generation = ?",
          before.owner,
          before.tenant,
          before.generation,
        );
      },
    );
    const ended = await endPitr(stub, {
      at: Date.now(),
      ownerId: 88,
      name: "web",
      was: null,
    });
    expect([ended.status, ended.body]).toEqual([
      422,
      expect.objectContaining({ type: "changed-hands" }),
    ]);
  });

  interface Standing {
    readonly name: string;
    readonly visibility: string;
    readonly version: number;
  }
  const standing = (stub: DurableObjectStub<RepoDomain>): Promise<Standing> =>
    runInDurableObject(stub, (_i: RepoDomain, state: DurableObjectState) =>
      state.storage.sql
        .exec<{ name: string; visibility: string; version: number }>(
          "SELECT name, visibility, version FROM repo",
        )
        .one(),
    );
  const was = {
    epoch: 0,
    version: 40,
    counters: {},
    forks: { network: null, forks: [], heads: [], cut: false },
    projects: { projects: [], autoAdds: [], cut: false },
  };
  /** The last number its audit log gave, and those of the entries that say it was restored, by an administrator. */
  const numbered = (
    stub: DurableObjectStub<RepoDomain>,
  ): Promise<readonly [number, readonly number[]]> =>
    runInDurableObject(
      stub,
      (_i: RepoDomain, { storage: { sql } }: DurableObjectState) =>
        [
          sql
            .exec<{ seq: number }>(
              "SELECT seq FROM sqlite_sequence WHERE name = 'audit_log'",
            )
            .one().seq,
          sql
            .exec<{ seq: number }>(
              "SELECT seq FROM audit_log WHERE json_extract(entry, '$.from.why') = 'restored' AND json_extract(entry, '$.admin')",
            )
            .toArray()
            .map((r) => r.seq),
        ] as const,
    );
  const queued = (
    stub: DurableObjectStub<RepoDomain>,
    type: string,
  ): Promise<number> =>
    runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec("SELECT 1 FROM actor_queue WHERE type = ?", type)
          .toArray().length,
    );

  it.each<{
    readonly name: string;
    readonly was: Pitr.Was | null;
    readonly then: Repo.Visibility;
    readonly now: Repo.Visibility;
    readonly tenant?: { readonly isPublic?: boolean; readonly up?: boolean };
  }>([
    {
      name: "stays public where nothing says otherwise",
      was: { ...was, visibility: "public" },
      then: "public",
      now: "public",
    },
    {
      name: "stays private where it was just before",
      was: { ...was, visibility: "private" },
      then: "public",
      now: "private",
    },
    {
      name: "is internal where it was just before",
      was: { ...was, visibility: "internal" },
      then: "public",
      now: "internal",
    },
    {
      name: "stays internal where it's public since",
      was: { ...was, visibility: "public" },
      then: "internal",
      now: "internal",
    },
    {
      name: "stays private where it was just before",
      was: { ...was, visibility: "private" },
      then: "internal",
      now: "private",
    },
    {
      name: "is private where nobody can say",
      was: null,
      then: "internal",
      now: "private",
    },
    {
      name: "stays private where it's public since",
      was: { ...was, visibility: "public" },
      then: "private",
      now: "private",
    },
    {
      name: "is private where its owner's Tenant has it private",
      was: { ...was, visibility: "public" },
      tenant: { isPublic: false },
      then: "public",
      now: "private",
    },
    {
      name: "is private where nobody can say",
      was: null,
      tenant: { up: false },
      then: "public",
      now: "private",
    },
  ])(
    "recovered to when it was $then, $name, and tells all of itself again",
    async ({ was, tenant, then, now }) => {
      const f = fakes();
      const { stub, repoId } = await repo(then, f);
      await drain(stub);
      Object.assign(f.tenant, tenant);
      f.sent.length = 0;
      f.epochs.length = 0;
      const at = Date.now();
      const ended = { at, ownerId: OWNER, name: "web-now", was };
      // An owner who runs the site: only an administrator can do it, so it says one did.
      expect(await endPitr(stub, ended, OWNER)).toEqual({
        status: 200,
        body: { keptNarrower: then !== now },
      });
      // As leaving public does anywhere: what it kept for other owners' issues goes.
      const left = then === "public" && now !== "public";
      expect(await queued(stub, "issues/deps-private")).toBe(left ? 1 : 0);
      const after = await standing(stub);
      // What the audit log says from here on is numbered above all its owner's Tenant has of it.
      const [next, restored] = await numbered(stub);
      expect(next).toBeGreaterThanOrEqual(at);
      expect(restored.length > 0).toBe(then !== now);
      for (const seq of restored) expect(seq).toBeGreaterThan(at);
      const visibility = now;
      expect(after).toMatchObject({ name: "web-now", visibility });
      // Past every version it had, which its wiki and whoever kept an answer go by.
      expect(after.version).toBeGreaterThanOrEqual(at);
      f.tenant.up = true;
      await drain(stub);
      expect(f.beacon.purged).toEqual(left ? [repoId] : []);
      expect(f.sent.slice(0, 3)).toMatchObject([
        { type: "repo/created", name: "web-now", visibility },
        { type: "repo/visibility", visibility },
        { type: "repo/facts" },
      ]);
      expect(Math.min(...f.epochs)).toBeGreaterThanOrEqual(at);
      // The answer lost and asked again: nothing starts over twice.
      const told = f.sent.length;
      expect((await endPitr(stub, ended)).status).toBe(200);
      await drain(stub);
      expect([f.sent.length, await standing(stub)]).toEqual([told, after]);
    },
  );

  /** Its counters, by table; and, with `to`, as a recovery puts them back. */
  const counters = (
    stub: DurableObjectStub<RepoDomain>,
    to?: Readonly<Record<string, number>>,
  ): Promise<Record<string, number>> =>
    runInDurableObject(
      stub,
      (_i: RepoDomain, { storage: { sql } }: DurableObjectState) => {
        if (to !== undefined) {
          sql.exec("DELETE FROM issue_numbers");
          sql.exec("DELETE FROM sqlite_sequence");
          for (const [name, seq] of Object.entries(to))
            sql.exec(
              "INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)",
              name,
              seq,
            );
        }
        return Object.fromEntries(
          sql
            .exec<{ name: string; seq: number }>(
              "SELECT name, seq FROM sqlite_sequence",
            )
            .toArray()
            .map((r) => [r.name, r.seq]),
        );
      },
    );
  /** Give the next issue number. */
  const give = (
    stub: DurableObjectStub<RepoDomain>,
  ): Promise<readonly number[]> =>
    runInDurableObject(
      stub,
      (_i: RepoDomain, { storage: { sql } }: DurableObjectState) => [
        sql
          .exec<{ n: number }>(
            "INSERT INTO issue_numbers (kind, at) VALUES ('issue', 1) RETURNING number AS n",
          )
          .one().n,
      ],
    );

  it("gives no number twice after a recovery, nor after that recovery is undone", async () => {
    const { stub } = await repo("public", fakes());
    await drain(stub);
    const then = await counters(stub);
    const given = [...(await give(stub)), ...(await give(stub))];
    /** What it is, as POST /pitr says just before a recovery. */
    const standingNow = (): Promise<Pitr.Was | null> =>
      runInDurableObject(
        stub,
        (_i: RepoDomain, { storage: { sql } }: DurableObjectState) =>
          PitrOps.standing(sql),
      );
    const before = await counters(stub);
    let at = Date.now();
    const end = async (was: Pitr.Was | null): Promise<void> => {
      // Later than the epoch of the one before.
      at += 60_000;
      expect(
        await endPitr(stub, { at, ownerId: OWNER, name: "web", was }),
      ).toEqual({
        status: 200,
        body: { keptNarrower: false },
      });
    };
    // Recovered to before both, then written to.
    let was = await standingNow();
    await counters(stub, then);
    await end(was);
    given.push(...(await give(stub)));
    const recovered = await counters(stub);
    // Undone: as it was before the recovery, and written to again.
    was = await standingNow();
    await counters(stub, before);
    await end(was);
    given.push(...(await give(stub)));
    expect(given).toEqual([...new Set(given)]);
    // People see these, so the gap is small.
    expect(given).toEqual([1, 2, 13, 24]);
    // The rest are past what they had too, in the undone one as well.
    const last = await counters(stub);
    for (const [name, seq] of Object.entries(recovered))
      if (name !== "ref_log" && name !== "pack_roots_changed")
        expect([name, last[name] ?? 0]).toEqual([
          name,
          expect.toSatisfy((n: number) => n > seq),
        ]);
  });

  it("takes the most forks, branches and Projects a recovery carries within the rows its routes declare", async () => {
    const { stub, repoId } = await repo("private", fakes());
    await drain(stub);
    const ids = Array.from({ length: 101 }, (_, i) => i + 1);
    const oid = (n: number) => n.toString(16).padStart(40, "0");
    // Its branches are where they were; the forks, the pulls from it and the Projects are all from since.
    await runInDurableObject(
      stub,
      (_i: RepoDomain, { storage: { sql } }: DurableObjectState) => {
        for (const n of ids)
          RefsSql.apply(
            sql,
            [
              {
                name: "refs/heads/b" + String(n),
                old: "0".repeat(40),
                new: oid(n),
              },
            ],
            { act: Acts.nobody, reason: "push", session: null },
            1,
            false,
          );
      },
    );
    const before = await momentOf(stub, [
      "fork_network",
      "forks",
      "fork_count",
      "fork_outgoing",
      "project_items",
      "auto_add_projects",
    ]);
    await runInDurableObject(
      stub,
      (_i: RepoDomain, { storage: { sql } }: DurableObjectState) => {
        ForksSql.setNetwork(sql, repoId);
        for (const n of ids) {
          ForksSql.insertFork(
            sql,
            {
              repoId: 10_000 + n,
              ownerId: OWNER,
              name: "fork-" + String(n),
              visibility: "public",
              createdAt: n,
            },
            OWNER,
          );
          ForksSql.markForkGone(sql, 10_000 + n, true);
          ForksSql.trackOutgoing(sql, "b" + String(n), 20_000 + n);
          sql.exec(
            "INSERT INTO project_items (number, project_id, item_id, joined_at) VALUES (1, ?, 1, 1)",
            30_000 + n,
          );
        }
        for (const n of ids.slice(0, 20))
          sql.exec(
            "INSERT INTO auto_add_projects (project_id) VALUES (?)",
            30_000 + n,
          );
      },
    );
    const said: Pitr.Was[] = [];
    const reading = await ownRowsOf(stub, async () => {
      const was = await runInDurableObject(
        stub,
        (_i: RepoDomain, { storage: { sql } }: DurableObjectState) =>
          PitrOps.standing(sql),
      );
      if (was !== null) said.push(was);
    });
    const [was] = said;
    if (was === undefined) return expect.fail("it can't say");
    expect([
      was.forks.forks.length,
      was.forks.heads.length,
      was.forks.cut,
      was.projects.projects.length,
      was.projects.autoAdds.length,
      was.projects.cut,
    ]).toEqual([100, 100, true, 100, 20, true]);
    await goBack(stub, before);
    // Each branch stood elsewhere, so the repository with a pull from it is told.
    const moved = {
      ...was,
      forks: {
        ...was.forks,
        heads: was.forks.heads.map((h) => ({ ...h, tip: oid(999) })),
      },
    };
    const ending = await ownRowsOf(stub, async () => {
      expect(
        await endPitr(stub, {
          at: Date.now(),
          ownerId: OWNER,
          name: "web",
          was: moved,
        }),
      ).toMatchObject({ status: 200 });
    });
    expect([
      await queued(stub, "forks/sync-outgoing"),
      await queued(stub, "project-items/settle"),
    ]).toEqual([100, 100]);
    console.log("MOST", reading, ending);
    const [set, ended] = (["/pitr", "/pitr/ended"] as const).map((path) =>
      declared(REPO_ROUTES, "POST", path),
    );
    expect(reading.read).toBeLessThanOrEqual(set?.read ?? 0);
    expect(ending.read).toBeLessThanOrEqual(ended?.read ?? 0);
    expect(ending.written).toBeLessThanOrEqual(ended?.written ?? 0);
  });

  it("leaves only the numbers people read where nobody can say how far they had got", async () => {
    const { stub } = await repo("public", fakes());
    await drain(stub);
    await give(stub);
    const before = await counters(stub);
    const at = Date.now();
    expect(
      await endPitr(stub, { at, ownerId: OWNER, name: "web", was: null }),
    ).toMatchObject({ status: 200 });
    const after = await counters(stub);
    expect(after["issue_numbers"]).toBe(1);
    expect(after["ref_log"]).toBe(before["ref_log"]);
    expect(after["repo_events"]).toBeGreaterThanOrEqual(at);
    expect(after["issue_comments"]).toBeGreaterThanOrEqual(1_000_000);
    // GraphQL's Int.
    expect(after["issue_comments"]).toBeLessThan(2 ** 31);
  });

  it("starts its streams over where its owner's Tenant has taken more than it ever sent", async () => {
    const f = fakes();
    const { stub } = await repo("public", f);
    await drain(stub);
    f.epochs.length = 0;
    f.sent.length = 0;
    // As after a recovery nobody told it of: made private since, and its next change goes unheard.
    Object.assign(f.tenant, { ahead: 10_000_000, isPublic: false });
    const edited = await stub.fetch("https://repo/", {
      method: "PATCH",
      headers: {
        ...(await as(OWNER)),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ description: "Back" }),
    });
    await edited.text();
    expect(edited.status).toBe(200);
    await drain(stub);
    expect(await standing(stub)).toMatchObject({ visibility: "private" });
    expect(f.epochs[0]).toBe(0);
    expect(f.epochs.at(-1)).toBeGreaterThan(1_000_000_000_000);
    expect(f.sent).toContainEqual(
      expect.objectContaining({
        type: "repo/visibility",
        visibility: "private",
      }),
    );
  });

  it("names a retire hand-back that collides `<name>-<agent>-N` rather than leave it with the agent", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("public", f);
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { kind: "service", purpose: "retire", for: TAKEN_OWNER },
    });
    const res = await stub.fetch("https://repo/transfer", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + seal,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: OWNER,
        to: TAKEN_OWNER,
        toTenant: OWNER,
        reason: "retire",
      } satisfies Repo.Transfer),
    });
    expect(res.status).toBe(200);
    expect(await res.json<Repo.Val>()).toMatchObject({
      ownerId: TAKEN_OWNER,
      name: "web-scout-2",
    });
    const id = String(repoId);
    expect(
      f.calls.filter((c) => /^(move|taken|rename) /.test(c)).slice(0, 4),
    ).toEqual([
      `move ${id} ${String(TAKEN_OWNER)} ${String(OWNER)}`,
      "taken web-scout,web-scout-2,web-scout-3,web-scout-4,web-scout-5,web-scout-6,web-scout-7,web-scout-8,web-scout-9,web-scout-10",
      `rename ${id} web-scout-2`,
      `move ${id} ${String(TAKEN_OWNER)} ${String(OWNER)}`,
    ]);
  });

  it("keeps the name a hand-back gave it when the move after it fails, for the next try (githost#858)", async () => {
    const f = fakes();
    const { directory } = f.ports;
    const move = directory.move.bind(directory);
    let moves = 0;
    Reflect.set(
      directory,
      "move",
      async (...args: Parameters<typeof move>): ReturnType<typeof move> => {
        moves += 1;
        if (moves === 2) throw new Error("the directory isn't answering");
        return await move(...args);
      },
    );
    const { stub } = await repo("public", f);
    const handBack = async (): Promise<Response> =>
      await stub.fetch("https://repo/transfer", {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " +
            (await testSeal({
              iss: "auth",
              key: TEST_KEYS.authPrivate,
              sub: { kind: "service", purpose: "retire", for: TAKEN_OWNER },
            })),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: OWNER,
          to: TAKEN_OWNER,
          toTenant: OWNER,
          reason: "retire",
        } satisfies Repo.Transfer),
      });
    const failed = await handBack();
    await failed.text();
    expect(failed.status).toBeGreaterThanOrEqual(500);
    const again = await handBack();
    expect(again.status).toBe(200);
    expect(await again.json<Repo.Val>()).toMatchObject({
      ownerId: TAKEN_OWNER,
      name: "web-scout-2",
    });
  });
});

describe("the record of who changed whether a repository can be reached", () => {
  const send = async (
    stub: DurableObjectStub<RepoDomain>,
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: unknown,
  ): Promise<number> => {
    const res = await stub.fetch("https://repo" + path, {
      method,
      headers: { ...headers, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    await res.text();
    return res.status;
  };
  // Each repository's log begins with its making (repo-create.test.ts): what follows is each test's.
  const short = (f: Fakes): unknown[] =>
    f.audited
      .slice(1)
      .map((e) => [e.home, e.what, e.by?.id ?? null, e.before, e.after]);

  it("says who made it public, and nothing for an edit that leaves that alone", async () => {
    const f = fakes();
    const { stub, name, repoId } = await repo("private", f);
    const patch = async (body: unknown): Promise<number> =>
      send(stub, "PATCH", "/", await as(OWNER), body);
    expect(await patch({ description: "a site" })).toBe(200);
    expect(await patch({ visibility: "public" })).toBe(200);
    expect(await patch({ visibility: "public" })).toBe(200);
    await drain(stub);
    expect(f.audited[0]).toMatchObject({
      by: null,
      what: "repository",
      before: null,
      after: { state: "live", visibility: "private", ownerId: OWNER },
    });
    expect(f.audited.slice(1)).toEqual([
      {
        v: 1,
        act: expect.any(String) as string,
        at: expect.any(Number) as number,
        by: { kind: "user", id: OWNER, owner: null, chain: [] },
        admin: false,
        through: { kind: "signed-in", id: null, session: null },
        from: null,
        what: "visibility",
        who: null,
        on: { kind: "repository", id: repoId },
        before: { visibility: "private" },
        after: { visibility: "public" },
        home: OWNER,
        origin: name,
      },
    ]);
  });

  it("moves only for a person who administers it, never while a run is unfinished, and leaves the last owner's setup behind", async () => {
    const f = fakes(new Map([[66, "write"]]));
    const { stub } = await repo("private", f);
    const as = async (id: number): Promise<Record<string, string>> => ({
      Authorization:
        "Bearer " +
        (await testSeal({
          iss: "auth",
          key: TEST_KEYS.authPrivate,
          sub: user(id),
        })),
    });
    const move = async (id: number): Promise<number> =>
      send(stub, "POST", "/transfer", await as(id), {
        from: OWNER,
        to: 88,
        toTenant: 88,
        reason: "user",
      });
    const sql = <T>(f: (sql: SqlStorage) => T): Promise<T> =>
      runInDurableObject(stub, (_i: RepoDomain, state: DurableObjectState) =>
        f(state.storage.sql),
      );
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        const q = state.storage.sql;
        // The rule as the last owner's people set it (written here, so with no act: its insert's
        // audit is set aside for this test).
        q.exec("DROP TRIGGER audit_protection_ai");
        q.exec(
          "INSERT INTO protection (pattern, rule, number) VALUES ('refs/heads/main', ?, 1)",
          JSON.stringify({ pr: true, bypass: [66], bypassTeams: [{ id: 3 }] }),
        );
        q.exec(
          "INSERT INTO webhooks (active, events, url, content_type, insecure_ssl, created_at, updated_at) " +
            "VALUES (1, '[\"push\"]', 'https://hooks.example/old', 'json', 0, 1, 1)",
        );
        // A secret is written in the act of whoever set it (ci 0036).
        AuditSql.act(
          state.storage,
          { actor: Audit.NOBODY, now: 1, homes: [] },
          () => {
            q.exec(
              "INSERT INTO ci_secrets (name, value, created_at, updated_at) VALUES ('DEPLOY', 'sealed', 1, 1)",
            );
            q.exec(
              "INSERT INTO ci_environment_secrets (environment_id, environment, name, value, created_at, updated_at) " +
                "VALUES (1, 'production', 'DEPLOY', 'sealed', 1, 1)",
            );
            q.exec(
              "INSERT INTO ci_environment_variables (environment_id, environment, name, value, created_at, updated_at) " +
                "VALUES (1, 'production', 'REGION', 'us', 1, 1)",
            );
          },
        );
        q.exec(
          "INSERT INTO ci_variables (name, value, created_at, updated_at) VALUES ('REGION', 'eu', 1, 1)",
        );
        q.exec("INSERT INTO ci_lends (id, allowed) VALUES (1, 1)");
        q.exec("INSERT INTO auto_add_projects (project_id) VALUES (7)");
        q.exec(
          "INSERT INTO ci_runs (workflow_id, run_number, event, head_oid, actor_id, triggering_actor_id, act, status, " +
            "suite_id, created_at, updated_at, started_at) VALUES (1, 1, 'push', 'a', 1, 1, 1, 'in_progress', 1, 0, 0, 0)",
        );
      },
    );
    // What the confirmation counts as staying behind, for whoever may move it.
    const left = async (id: number) =>
      stub.fetch("https://repo/transfer", { headers: await as(id) });
    expect((await left(66)).status).toBe(403);
    expect(await (await left(OWNER)).json()).toEqual({
      hooks: 1,
      secrets: 2,
      variables: 2,
      bypassRules: 1,
    });
    // Someone who only writes here can't; nor can the owner while a run is unfinished.
    expect(await move(66)).toBe(403);
    expect(await move(OWNER)).toBe(409);
    await sql((q) => q.exec("UPDATE ci_runs SET status = 'completed'"));
    expect(await move(OWNER)).toBe(200);
    expect(f.calls).toContain(
      "reserve " +
        String(
          await sql(
            (q) =>
              q.exec<{ id: number }>("SELECT repo_id AS id FROM repo").one().id,
          ),
        ),
    );
    expect(
      await sql((q) => ({
        rule: q.exec<{ r: string }>("SELECT rule AS r FROM protection").one().r,
        hooks: q.exec<{ n: number }>("SELECT count(*) AS n FROM webhooks").one()
          .n,
        secrets: q
          .exec<{ n: number }>("SELECT count(*) AS n FROM ci_secrets")
          .one().n,
        variables: q
          .exec<{ n: number }>(
            "SELECT (SELECT count(*) FROM ci_variables) + (SELECT count(*) FROM ci_environment_variables) AS n",
          )
          .one().n,
        adding: q
          .exec<{ n: number }>("SELECT count(*) AS n FROM auto_add_projects")
          .one().n,
        // Whether the owner's other repositories may call its workflows (ci-lend-ops.ts).
        lends: q.exec<{ allowed: number }>("SELECT allowed FROM ci_lends").one()
          .allowed,
        // Whom it moved from, for good: a workflow here may still name them (ci-called-ops.ts).
        past: q
          .exec<{ id: number }>("SELECT owner_id AS id FROM repo_past_owners")
          .toArray(),
      })),
    ).toEqual({
      rule: JSON.stringify({ pr: true, bypass: [], bypassTeams: [] }),
      hooks: 0,
      secrets: 0,
      variables: 0,
      adding: 0,
      lends: 0,
      past: [{ id: OWNER }],
    });
  });

  it("tells both owners of a transfer", async () => {
    const f = fakes();
    const { stub } = await repo("private", f);
    const front = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: user(OWNER),
    });
    expect(
      await send(
        stub,
        "POST",
        "/transfer",
        { Authorization: "Bearer " + front },
        { from: OWNER, to: 88, toTenant: 88, reason: "user" },
      ),
    ).toBe(200);
    await drain(stub);
    const moved = ["owner", OWNER, { ownerId: OWNER }, { ownerId: 88 }];
    expect(short(f)).toEqual([
      [OWNER, ...moved],
      [88, ...moved],
    ]);
    const removed = f.sent.find((e) => e.type === "repo/removed");
    expect(removed).toMatchObject({
      why: "repository-transferred",
      cause: { act: f.audited[1]?.act, by: { id: OWNER } },
    });
  });

  it("tells its owner's search all of itself again for an administrator, through api's seal alone, and changes nothing else", async () => {
    const f = fakes();
    const { stub } = await repo("private", f);
    await runInDurableObject(stub, (_i, state: DurableObjectState) => {
      const { sql } = state.storage;
      sql.exec(
        "INSERT INTO issue_numbers (number, kind, at) VALUES (1, 'issue', 1), (2, 'issue', 1)",
      );
      sql.exec(
        "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at, blocked_by_open, blocked_by_total) " +
          "VALUES (1, 0, 'one', 11, 'owner', 'open', 1, 7, 1, 1), (2, 0, 'two', 11, 'owner', 'open', 1, 9, 0, 0)",
      );
    });
    await drain(stub);
    const kept = (): Promise<unknown> =>
      runInDurableObject(stub, (_i, state: DurableObjectState) => ({
        issues: state.storage.sql.exec("SELECT * FROM issues").toArray(),
        repo: state.storage.sql.exec("SELECT * FROM repo").toArray(),
      }));
    const ask = async (purpose: string): Promise<number> =>
      send(stub, "POST", "/retell", {
        Authorization:
          "Bearer " +
          (await testSeal({
            iss: "api",
            key: TEST_KEYS.apiPrivate,
            sub: { kind: "service", purpose, anonymous: true },
          })),
      });
    const telling = async (): Promise<unknown> => {
      const r = await stub.fetch("https://repo/retell", {
        headers: {
          Authorization:
            "Bearer " +
            (await testSeal({
              iss: "api",
              key: TEST_KEYS.apiPrivate,
              sub: { kind: "service", purpose: "retell", anonymous: true },
            })),
        },
      });
      return r.json();
    };
    const before = await kept();
    const from = f.sent.length;
    expect(await telling()).toEqual({ telling: false });
    expect(await ask("reclaim-due"), "only its own seal").toBe(401);
    expect(await ask("retell")).toBe(202);
    expect(await ask("retell")).toBe(202);
    expect(await telling()).toEqual({ telling: true });
    await drain(stub);
    await drain(stub);
    expect(await telling()).toEqual({ telling: false });
    const told = f.sent.slice(from);
    // Each once, though it was asked twice, and nothing that a feed, an inbox or a webhook hears.
    expect(told.map((e) => e.type)).toEqual([
      "repo/facts",
      "repo/saved-names",
      "review/upsert",
      "review/upsert",
    ]);
    // The repository's own facts first, as they are (githost#748), then what it holds.
    expect(told).toMatchObject([
      { type: "repo/facts", archived: false, hasIssues: true },
      { names: [], missing: [] },
      { entry: { number: 1, updatedAt: 7, blocked: true, blocking: false } },
      { entry: { number: 2, updatedAt: 9, blocked: false, blocking: false } },
    ]);
    expect(await kept()).toEqual(before);
  });

  it("gives the new owner its issues, pull requests and labels on a transfer, and the old one again when it's handed back", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("private", f);
    await runInDurableObject(stub, (_i, state: DurableObjectState) => {
      const { sql } = state.storage;
      sql.exec("INSERT INTO labels (name, created_at) VALUES ('bug', 1)");
      sql.exec(
        "INSERT INTO issue_numbers (number, kind, at) VALUES (1, 'issue', 1), (2, 'pull', 1)",
      );
      sql.exec(
        "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) " +
          "VALUES (1, 0, 't', 11, 'owner', 'open', 1, 1), (2, 1, 'p', 11, 'owner', 'open', 1, 1)",
      );
      sql.exec("INSERT INTO issue_labels (number, label_id) VALUES (1, 1)");
    });
    await drain(stub);
    // Each move by whoever owns it then.
    const transfer = async (from: number, to: number): Promise<number> =>
      send(
        stub,
        "POST",
        "/transfer",
        {
          Authorization:
            "Bearer " +
            (await testSeal({
              iss: "auth",
              key: TEST_KEYS.authPrivate,
              sub: user(from),
            })),
        },
        { from, to, toTenant: to, reason: "user" },
      );
    // What the owner's Tenant is told after it's told the repository is its own.
    const told = (): string[] => {
      const at = f.sent.findLastIndex((e) => e.type === "repo/created");
      return f.sent
        .slice(at + 1)
        .flatMap((e) => {
          const told = e as {
            type: string;
            repoId?: number;
            label?: { labelId: number };
            entry?: { repoId: number; number: number };
          };
          if (told.type === "repo/label" && told.repoId === repoId)
            return [told.type + " " + String(told.label?.labelId)];
          if (told.type === "review/upsert" && told.entry?.repoId === repoId)
            return [told.type + " " + String(told.entry.number)];
          return [];
        })
        .sort();
    };
    const all = ["repo/label 1", "review/upsert 1", "review/upsert 2"];
    expect(await transfer(OWNER, 88)).toBe(200);
    await drain(stub);
    await drain(stub);
    expect(told()).toEqual(all);
    // Handed back: the old owner dropped them when it was told the repository left.
    expect(await transfer(88, OWNER)).toBe(200);
    await drain(stub);
    await drain(stub);
    expect(told()).toEqual(all);
    // A second transfer before the first one's telling is done starts it again for the newest owner.
    expect(await transfer(OWNER, 88)).toBe(200);
    expect(await transfer(88, 99)).toBe(200);
    await drain(stub);
    await drain(stub);
    expect(told()).toEqual(all);
    // A retired agent's hand-back, within one payer: the owner hears them too, at a generation the
    // repository chose, one past the last, so the Tenant can keep its versions.
    const handed = await stub.fetch("https://repo/transfer", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " +
          (await testSeal({
            iss: "auth",
            key: TEST_KEYS.authPrivate,
            sub: { kind: "service", purpose: "retire", for: 99 },
          })),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: 99,
        to: 77,
        toTenant: 99,
        reason: "retire",
      }),
    });
    expect(handed.status).toBe(200);
    await drain(stub);
    await drain(stub);
    expect(told()).toEqual(all);
    const generation = await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ g: number }>("SELECT generation AS g FROM repo")
          .one().g,
    );
    expect(generation).toBe(5);
  });

  it("has the delete, the restore and the purge, and the purge waits until its owner has them", async () => {
    const f = fakes();
    const { stub, repoId } = await repo("private", f);
    const remove = async (): Promise<number> =>
      send(stub, "DELETE", "/", await as(OWNER));
    expect(await remove()).toBe(204);
    await drain(stub);
    expect(await send(stub, "POST", "/restore", await as(OWNER))).toBe(200);
    await drain(stub);
    expect(await remove()).toBe(204);
    await drain(stub);
    const [live, deleted, deleting] = ["live", "deleted", "deleting"].map(
      (state) => ({ state }),
    );
    const before = [
      [OWNER, "repository", OWNER, live, deleted],
      [OWNER, "repository", OWNER, deleted, live],
      [OWNER, "repository", OWNER, live, deleted],
    ];
    expect(short(f)).toEqual(before);
    // The window ends while the owner's Tenant can't take the log's copies.
    f.tenant.audits = false;
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        sql.exec("UPDATE repo_deletion SET restorable_until = 0");
        sql.exec(
          "UPDATE actor_queue SET scheduled = 0 WHERE type = 'repo/purge'",
        );
      },
    );
    await drain(stub);
    expect(f.calls).not.toContain(`unlist ${String(repoId)}`);
    f.tenant.audits = true;
    await drain(stub);
    expect(f.calls).toContain(`unlist ${String(repoId)}`);
    expect(short(f)).toEqual([
      ...before,
      [OWNER, "repository", null, deleted, deleting],
    ]);
    // Nobody did it: it followed from the delete.
    const purged = f.audited.at(-1);
    expect(purged?.from).toEqual({
      act: f.audited.at(-2)?.act,
      why: "window-ended",
    });
    expect(f.causes).toEqual([
      { act: purged?.act, by: null, admin: false, through: null },
    ]);
  });
});

describe("point-in-time recovery (S(api, admin))", () => {
  it("is api's administrator seal's alone, and says when the storage refuses the moment", async () => {
    const f = fakes();
    const { stub } = await repo("private", f);
    const admin = {
      Authorization:
        "Bearer " +
        (await testSeal({
          iss: "api",
          key: TEST_KEYS.apiPrivate,
          sub: { kind: "service", purpose: "admin", for: 1 },
        })),
    };
    const pitr = (
      headers: Record<string, string>,
      body: unknown,
    ): Promise<Response> =>
      stub.fetch("https://repo/pitr", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    // The repository's own admin is not a site administrator.
    expect((await pitr(await as(OWNER), { at: Date.now() })).status).toBe(401);
    for (const bad of [{}, { at: "yesterday" }, { bookmark: "" }, []])
      expect([bad, (await pitr(admin, bad)).status]).toEqual([bad, 400]);
    // Its making is still on its way to its owner's audit log, and going back would lose it.
    const early = await pitr(admin, { at: Date.now() - 60_000 });
    expect([early.status, await early.json()]).toEqual([
      503,
      expect.objectContaining({ type: "pitr-waiting" }),
    ]);
    await drain(stub);
    // workerd keeps no history: the moment is refused with the storage's reason, not a 500.
    for (const to of [{ at: Date.now() - 60_000 }, { bookmark: "nonsense" }]) {
      const refused = await pitr(admin, to);
      expect([to, refused.status]).toEqual([to, 422]);
      expect(await refused.text()).toContain("point-in-time recovery refused");
    }
    // POST /pitr/restart calls ctx.abort(), which the Workers pool can't watch from its own isolate
    // (the abort ends the test's too); api's admin.test sees it called, after a recovery only.
  });
});

describe("what an agent spent on an issue here (POST /spend/goal, program #389)", () => {
  const MINE = 1_099_511_700_010;
  const STRANGER = 1_099_511_700_011;
  const STRANGER_OWNER = 99;
  const tell = async (
    stub: DurableObjectStub<RepoDomain>,
    agentId: number,
    ownerId: number,
    issue: { number: number },
    microUsd: number,
    purpose = "usage/goal",
    chain: readonly number[] = [],
    budgetId = agentId,
  ): Promise<{ status: number; accepted?: boolean }> => {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { kind: "service", purpose, for: agentId },
    });
    const res = await stub.fetch("https://repo/spend/goal", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + seal,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ownerId,
        chain,
        budgetId,
        issue,
        microUsd,
        at: 5,
      }),
    });
    return res.status === 200
      ? { status: 200, ...(await res.json<{ accepted: boolean }>()) }
      : { status: res.status };
  };
  const kept = async (
    stub: DurableObjectStub<RepoDomain>,
  ): Promise<unknown[]> =>
    await runInDurableObject(stub, (_i, state: DurableObjectState) =>
      state.storage.sql
        .exec(
          "SELECT subject, agent_id, budget_id, owner_id, micro_usd, at FROM costs ORDER BY subject, agent_id, budget_id",
        )
        .toArray(),
    );

  /** An agent's home answers it unrestricted (a grant of null): its owner's role is its reach. */
  const unrestricted = (
    stub: DurableObjectStub<RepoDomain>,
    f: Fakes,
  ): Promise<void> =>
    runInDurableObject(stub, (instance: RepoDomain) => {
      instance.ports = {
        ...f.ports,
        tenant: {
          ...f.ports.tenant,
          standing: async (_homeId, accountId) => ({
            accountId,
            version: 0,
            ended: false,
            stopped: null,
            stoppedBy: null,
            resumedAt: null,
            retiredAt: null,
          }),
        },
      };
    });

  /** GET /spend as api asks it for `who`. */
  const readAs = async (
    stub: DurableObjectStub<RepoDomain>,
    query: string,
    who: number,
    /** Only these permissions, as a token with limits has them; everything otherwise. */
    scopes?: Readonly<Record<string, "read" | "write">>,
  ): Promise<{ status: number; body?: unknown }> => {
    const seal = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: {
        kind: "service",
        purpose: "collab",
        on: await testSeal({
          iss: "auth",
          key: TEST_KEYS.authPrivate,
          sub:
            scopes === undefined
              ? user(who)
              : {
                  ...user(who),
                  token: {
                    id: "t1",
                    scopes,
                    repos: "all",
                    refs: null,
                    paths: null,
                    expiresAt: null,
                    agentsOrg: null,
                  },
                  credential: { kind: "token", id: "t1", expiresAt: null },
                },
        }),
      },
    });
    const res = await stub.fetch("https://repo/spend" + query, {
      headers: { Authorization: "Bearer " + seal },
    });
    return res.status === 200
      ? { status: 200, body: await res.json() }
      : { status: res.status };
  };

  it("keeps what an agent has spent on an issue that's here, by the budget it came from, the larger each time", async () => {
    const f = fakes(new Map([[MINE, "admin"]]));
    const { stub } = await repo("private", f);
    await unrestricted(stub, f);
    await runInDurableObject(stub, (_i, state: DurableObjectState) => {
      state.storage.sql.exec(
        "INSERT INTO issue_numbers (number, kind, at) VALUES (1, 'issue', 1)",
      );
      state.storage.sql.exec(
        "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) VALUES (1, 0, 't', 11, 'owner', 'open', 1, 1)",
      );
    });
    expect(await tell(stub, MINE, OWNER, { number: 1 }, 300)).toEqual({
      status: 200,
      accepted: true,
    });
    // Working on it is being at work here (githost#907).
    expect(
      await runInDurableObject(stub, (_i, state: DurableObjectState) =>
        state.storage.sql.exec("SELECT * FROM agent_acted").toArray(),
      ),
    ).toEqual([{ agent_id: MINE, at: 5 }]);
    // A late or repeated message never takes it back.
    await tell(stub, MINE, OWNER, { number: 1 }, 100);
    // From another budget, it's another sum.
    const ABOVE = MINE - 1;
    await tell(stub, MINE, OWNER, { number: 1 }, 50, undefined, [], ABOVE);
    const row = { subject: "#1", agent_id: MINE, owner_id: OWNER, at: 5 };
    expect(await kept(stub)).toEqual([
      { ...row, budget_id: ABOVE, micro_usd: 50 },
      { ...row, budget_id: MINE, micro_usd: 300 },
    ]);
  });

  it("refuses an issue that isn't here, and an agent that can't read here", async () => {
    const f = fakes(new Map([[MINE, "admin"]]));
    const { stub } = await repo("private", f);
    await unrestricted(stub, f);
    await runInDurableObject(stub, (_i, state: DurableObjectState) => {
      state.storage.sql.exec(
        "INSERT INTO issue_numbers (number, kind, at) VALUES (1, 'issue', 1)",
      );
      state.storage.sql.exec(
        "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) VALUES (1, 0, 't', 11, 'owner', 'open', 1, 1)",
      );
    });
    expect(await tell(stub, MINE, OWNER, { number: 7 }, 300)).toEqual({
      status: 200,
      accepted: false,
    });
    // Another owner's agent aiming its goal at an issue in a private repository it can't read.
    expect(
      await tell(stub, STRANGER, STRANGER_OWNER, { number: 1 }, 300),
    ).toEqual({ status: 200, accepted: false });
    expect(await kept(stub)).toEqual([]);
    // Only auth's usage/goal claim is let in.
    expect(
      (await tell(stub, MINE, OWNER, { number: 1 }, 300, "retire")).status,
    ).toBe(401);
  });

  it("keeps an issue here as an agent's goal only where the agent reads it, and says to auth alone whether it did (githost#1131)", async () => {
    const roles = new Map<number, Reach.RoleAnswer["role"]>([[MINE, "admin"]]);
    const f = fakes(roles);
    const { stub } = await repo("private", f);
    await unrestricted(stub, f);
    await runInDurableObject(stub, (_i, state: DurableObjectState) => {
      state.storage.sql.exec(
        "INSERT INTO issue_numbers (number, kind, at) VALUES (1, 'issue', 1)",
      );
      state.storage.sql.exec(
        "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) VALUES (1, 0, 't', 11, 'owner', 'open', 1, 1)",
      );
    });
    const says = async (
      agentId: number,
      ownerId: number,
      number: number | null,
      at: number,
      purpose = "goal/issue",
    ): Promise<[number, unknown]> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { kind: "service", purpose, for: agentId },
      });
      const res = await stub.fetch("https://repo/goals", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ownerId,
          chain: [],
          goal:
            number === null
              ? null
              : { number, setBy: ownerId, setByPerson: null },
          at,
        }),
      });
      const answer: unknown = await res.json();
      return [res.status, res.status === 200 ? answer : ""];
    };
    const on = async (): Promise<unknown[]> =>
      await runInDurableObject(stub, (_i, state: DurableObjectState) =>
        state.storage.sql
          .exec(
            "SELECT agent_id, number FROM agent_goals WHERE number IS NOT NULL ORDER BY agent_id",
          )
          .toArray(),
      );
    // Another owner's agent whose goal names an issue in a private repository it can't read, and an issue that
    // isn't here: neither is kept, and the answer doesn't say which it was.
    const kept = [200, { accepted: true }];
    const refused = [200, { accepted: false }];
    expect(await says(STRANGER, STRANGER_OWNER, 1, 5)).toEqual(refused);
    expect(await says(MINE, OWNER, 7, 5)).toEqual(refused);
    expect(await on()).toEqual([]);
    expect(await says(MINE, OWNER, 1, 6)).toEqual(kept);
    expect(await on()).toEqual([{ agent_id: MINE, number: 1 }]);
    // Refused before it had a role here, and told again once it has one: kept.
    roles.set(STRANGER, "read");
    expect(await says(STRANGER, STRANGER_OWNER, 1, 6)).toEqual(kept);
    expect(await on()).toHaveLength(2);
    expect(await says(STRANGER, STRANGER_OWNER, null, 7)).toEqual(kept);
    // One from before that comes late takes nothing back; its end does.
    expect(await says(MINE, OWNER, null, 5)).toEqual(kept);
    expect(await on()).toEqual([{ agent_id: MINE, number: 1 }]);
    expect(await says(MINE, OWNER, null, 7)).toEqual(kept);
    expect(await on()).toEqual([]);
    // Only auth's goal/issue claim is let in, and only a goal is one.
    expect((await says(MINE, OWNER, 1, 8, "usage/goal"))[0]).toBe(401);
    expect((await says(MINE, OWNER, -1, 8))[0]).toBe(400);
  });

  it("keeps what a rule's sessions spent, the larger each time, and answers it to a reader (githost#114)", async () => {
    const f = fakes();
    const { stub } = await repo("private", f);
    const tellRule = async (
      agentId: number,
      body: Record<string, unknown>,
      purpose = "usage/cause",
    ): Promise<number> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { kind: "service", purpose, for: agentId },
      });
      const res = await stub.fetch("https://repo/spend/rule", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      return res.status;
    };
    const rule = {
      ownerId: OWNER,
      kind: "mod",
      rule: "staleStatus",
      budgetId: MINE,
      microUsd: 300,
      at: 9,
    };
    expect(await tellRule(MINE, rule)).toBe(204);
    // A late or repeated message never takes it back.
    expect(
      await tellRule(MINE, {
        ...rule,
        microUsd: 100,
        at: 6,
      }),
    ).toBe(204);
    expect(
      await tellRule(STRANGER, {
        ...rule,
        ownerId: STRANGER_OWNER,
        microUsd: 900,
      }),
    ).toBe(204);
    expect(
      await tellRule(MINE, {
        ...rule,
        kind: "assignment",
        rule: "",
        microUsd: 40,
      }),
    ).toBe(204);
    expect(await tellRule(MINE, { ...rule, kind: "Not a kind" })).toBe(400);
    expect(await tellRule(MINE, { ...rule, ownerId: 0 })).toBe(400);
    expect(await tellRule(MINE, { ...rule, budgetId: 0 })).toBe(400);
    // Only auth's usage/cause claim is let in.
    expect(await tellRule(MINE, rule, "usage/goal")).toBe(401);
    const read = async (
      query: string,
      who: number,
    ): Promise<{ status: number; body?: unknown }> => {
      const seal = await testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: {
          kind: "service",
          purpose: "collab",
          on: await testSeal({
            iss: "auth",
            key: TEST_KEYS.authPrivate,
            sub: user(who),
          }),
        },
      });
      const res = await stub.fetch("https://repo/spend/rules" + query, {
        headers: { Authorization: "Bearer " + seal },
      });
      return res.status === 200
        ? { status: 200, body: await res.json() }
        : { status: res.status };
    };
    expect(await read("?limit=2", OWNER)).toEqual({
      status: 200,
      body: {
        rows: [
          {
            ...rule,
            agentId: STRANGER,
            ownerId: STRANGER_OWNER,
            microUsd: 900,
            weekMicroUsd: 900,
          },
          // All of it this week, and the late message added nothing.
          { ...rule, agentId: MINE, ownerId: OWNER, weekMicroUsd: 300 },
        ],
        more: true,
      },
    });
    const spent = async (): Promise<number[][]> => {
      const { rows } = (await read("?limit=2", OWNER)).body as {
        rows: { agentId: number; microUsd: number; weekMicroUsd: number }[];
      };
      return rows.map((r) => [r.agentId, r.microUsd, r.weekMicroUsd]);
    };
    const daysAgo = (days: number): Promise<unknown> =>
      runInDurableObject(stub, (_i, state: DurableObjectState) =>
        state.storage.sql.exec("UPDATE cost_days SET day = day - ?", days),
      );
    expect(await spent()).toEqual([
      [STRANGER, 900, 900],
      [MINE, 300, 300],
    ]);
    // A day's spend is what the sum grew by: told 500 so far, 200 of it is new, on another day.
    await daysAgo(6);
    expect(await tellRule(MINE, { ...rule, microUsd: 500 })).toBe(204);
    expect(await spent()).toEqual([
      [STRANGER, 900, 900],
      [MINE, 500, 500],
    ]);
    // A day later the first day is out of the week, and the next telling drops its row.
    await daysAgo(1);
    expect(await spent()).toEqual([
      [STRANGER, 900, 0],
      [MINE, 500, 200],
    ]);
    expect(await tellRule(MINE, { ...rule, microUsd: 600 })).toBe(204);
    expect(await spent()).toEqual([
      [STRANGER, 900, 0],
      [MINE, 600, 300],
    ]);
    const kept = await runInDurableObject(
      stub,
      (_i, state: DurableObjectState) =>
        state.storage.sql
          .exec(
            "SELECT micro_usd AS n FROM cost_days WHERE subject = 'mod/staleStatus' AND agent_id = ? ORDER BY day",
            MINE,
          )
          .toArray(),
    );
    expect(kept).toEqual([{ n: 200 }, { n: 100 }]);
    expect((await read("?limit=0", OWNER)).status).toBe(400);
    // Someone who can't read this private repository learns nothing of it.
    expect((await read("", 4242)).status).toBe(404);
  });

  it("reaches the repository as the agent's own seal would: through its chain", async () => {
    // An agent another agent made, its reach here through its maker's: asked with no chain, it
    // read as a stranger and its spend went to "Not said" for good.
    const MAKER = 1_099_511_700_012;
    const base = fakes();
    const f: Fakes = {
      ...base,
      ports: {
        ...base.ports,
        tenant: {
          ...base.ports.tenant,
          role: async (t, q) => {
            const answer = await base.ports.tenant.role(t, q);
            return q.chain.includes(MAKER)
              ? { ...answer, role: "read", inside: true }
              : answer;
          },
        },
      },
    };
    const { stub } = await repo("private", f);
    await unrestricted(stub, f);
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        sql.exec(
          "INSERT INTO issue_numbers (number, kind, at) VALUES (1, 'issue', 1)",
        );
        sql.exec(
          "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) VALUES (1, 0, 't', 11, 'owner', 'open', 1, 1)",
        );
      },
    );
    expect(
      await tell(stub, MINE, OWNER, { number: 1 }, 300, "usage/goal", [
        MAKER,
        OWNER,
      ]),
    ).toEqual({ status: 200, accepted: true });
    expect(await tell(stub, MINE, OWNER, { number: 1 }, 300)).toEqual({
      status: 200,
      accepted: false,
    });
  });

  it("says an agent's budget is used up at work on an issue here, once for each funding, with no amount", async () => {
    const f = fakes(new Map([[MINE, "admin"]]));
    const { stub } = await repo("private", f);
    await unrestricted(stub, f);
    await runInDurableObject(stub, (_i, state: DurableObjectState) => {
      state.storage.sql.exec(
        "INSERT INTO issue_numbers (number, kind, at) VALUES (1, 'issue', 1)",
      );
      state.storage.sql.exec(
        "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) VALUES (1, 0, 't', 11, 'owner', 'open', 1, 1)",
      );
    });
    const BUDGET = MINE - 1;
    const spent = async (
      over: Record<string, unknown> = {},
      { agentId = MINE, purpose = "usage/goal" } = {},
    ): Promise<number> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { kind: "service", purpose, for: agentId },
      });
      const res = await stub.fetch("https://repo/spend/spent", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ownerId: OWNER,
          chain: [],
          budgetId: BUDGET,
          issue: { number: 1 },
          funded: 100,
          ...over,
        }),
      });
      return res.status;
    };
    const events = (): Promise<unknown[]> =>
      runInDurableObject(stub, (_i, state: DurableObjectState) =>
        state.storage.sql
          .exec(
            "SELECT type, actor_id, subject_kind, subject_id, payload FROM repo_events WHERE type = 'budget.spent' ORDER BY seq",
          )
          .toArray(),
      );
    expect(await spent()).toBe(204);
    const said = {
      type: "budget.spent",
      actor_id: MINE,
      subject_kind: "budget",
      subject_id: String(BUDGET),
      payload: JSON.stringify({ issue: 1 }),
    };
    expect(await events()).toEqual([said]);
    // Told again, or of an older funding: nothing more.
    await spent();
    await spent({ funded: 90 });
    expect(await events()).toEqual([said]);
    // Given more, and used up again.
    await spent({ funded: 200 });
    expect(await events()).toEqual([said, said]);
    // It's no spend here, and no spend takes it back.
    await tell(stub, MINE, OWNER, { number: 1 }, 300, undefined, [], BUDGET);
    await spent({ funded: 200 });
    expect(await events()).toHaveLength(2);
    // Of an issue that isn't here, or by an agent that can't read here: nothing.
    expect(await spent({ issue: { number: 7 }, funded: 300 })).toBe(204);
    expect(
      await spent(
        { ownerId: STRANGER_OWNER, funded: 300 },
        { agentId: STRANGER },
      ),
    ).toBe(204);
    expect(await events()).toHaveLength(2);
    expect(await spent({ funded: "now" })).toBe(400);
    expect(await spent({}, { purpose: "usage/cause" })).toBe(401);
  });

  it("answers what was spent on an issue or a pull request, largest first, to whoever may read it (GET /spend)", async () => {
    const f = fakes();
    const { stub } = await repo("private", f);
    await runInDurableObject(stub, (_i, state: DurableObjectState) => {
      const { sql } = state.storage;
      for (const [number, isPull, title] of [
        [1, 0, "Tides"],
        [2, 1, "Add tides"],
        [3, 0, "Nothing spent"],
      ] as const) {
        sql.exec(
          "INSERT INTO issue_numbers (number, kind, at) VALUES (?, ?, 1)",
          number,
          isPull === 1 ? "pull" : "issue",
        );
        sql.exec(
          "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) VALUES (?, ?, ?, 11, 'owner', 'open', 1, 1)",
          number,
          isPull,
          title,
        );
      }
      // One deleted since: its rows are kept with it.
      sql.exec(
        "INSERT INTO issue_numbers (number, kind, at) VALUES (4, 'issue', 1)",
      );
      sql.exec(
        "INSERT INTO issues_hidden (number, hidden_at, hidden_by, purge_at, row) VALUES (4, 1, 11, 9, '{}')",
      );
      for (const [subject, agent, microUsd, at] of [
        ["#1", 5, 300, 9],
        ["#1", 6, 900, 8],
        ["#1", 7, 0, 8],
        ["#2", 6, 20, 6],
        ["#4", 6, 70, 6],
        ["mod/stale", 6, 5000, 8],
      ] as const)
        sql.exec(
          "INSERT INTO costs (subject, agent_id, budget_id, owner_id, micro_usd, at) VALUES (?, ?, 5, 40, ?, ?)",
          subject,
          agent,
          microUsd,
          at,
        );
    });
    const row = (agentId: number, microUsd: number, at: number) => ({
      issue: { number: 1 },
      title: "Tides",
      agentId,
      budgetId: 5,
      ownerId: 40,
      microUsd,
      at,
    });
    expect(await readAs(stub, "?number=1", OWNER)).toEqual({
      status: 200,
      body: { rows: [row(6, 900, 8), row(5, 300, 9)], more: false },
    });
    expect((await readAs(stub, "?number=1&limit=1", OWNER)).body).toEqual({
      rows: [row(6, 900, 8)],
      more: true,
    });
    expect((await readAs(stub, "?number=3", OWNER)).body).toEqual({
      rows: [],
      more: false,
    });
    const status = async (
      query: string,
      who = OWNER,
      scopes?: Readonly<Record<string, "read" | "write">>,
    ) => (await readAs(stub, query, who, scopes)).status;
    // Deleted, never made, and no number at all.
    expect(await status("?number=4")).toBe(410);
    expect(await status("?number=7")).toBe(404);
    expect(await status("")).toBe(400);
    // Someone who can't read this private repository learns nothing of it.
    expect(await status("?number=1", 4242)).toBe(404);
    // A token with limits hears of what it may read: the issue, or the pull request.
    expect([
      await status("?number=1", OWNER, { issues: "read" }),
      await status("?number=2", OWNER, { issues: "read" }),
      await status("?number=1", OWNER, { pull_requests: "read" }),
      await status("?number=2", OWNER, { pull_requests: "read" }),
    ]).toEqual([200, 403, 403, 200]);
    // Only a front reads it: the rows are unfiltered, so never on the caller's own credential.
    const own = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: user(OWNER),
    });
    expect(
      (
        await stub.fetch("https://repo/spend?number=1", {
          headers: { Authorization: "Bearer " + own },
        })
      ).status,
    ).toBe(401);
  });

  /** The spend routes measured beside a few rows and beside `size` of each kind (#220). */
  async function measuredSpend(size: number): Promise<Map<string, Use>> {
    const f = fakes(new Map([[MINE, "admin"]]));
    const { stub } = await repo("private", f);
    await unrestricted(stub, f);
    const today = Math.floor(Date.now() / 86_400_000);
    await runInDurableObject(stub, (_i, state: DurableObjectState) => {
      const { sql } = state.storage;
      sql.exec(
        "INSERT INTO issue_numbers (number, kind, at) VALUES (1, 'issue', 1)",
      );
      sql.exec(
        "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) VALUES (1, 0, 't', 11, 'owner', 'open', 1, 1)",
      );
      // Rules' rows, each larger than any issue's and grown on each of the last seven days, and as
      // many agents' rows on issue 1.
      for (let i = 0; i < size; i++) {
        sql.exec(
          "INSERT INTO costs (subject, agent_id, budget_id, owner_id, micro_usd, at) VALUES (?, ?, ?, ?, ?, 1)",
          "mod/r" + String(i),
          STRANGER,
          STRANGER,
          STRANGER_OWNER,
          1_000_000 + i,
        );
        for (let d = 0; d < 7; d++)
          sql.exec(
            "INSERT INTO cost_days (subject, agent_id, budget_id, day, micro_usd) VALUES (?, ?, ?, ?, 1)",
            "mod/r" + String(i),
            STRANGER,
            STRANGER,
            today - d,
          );
        sql.exec(
          "INSERT INTO costs (subject, agent_id, budget_id, owner_id, micro_usd, at) VALUES ('#1', ?, ?, ?, ?, 1)",
          STRANGER + 1 + i,
          STRANGER + 1 + i,
          STRANGER_OWNER,
          1 + i,
        );
      }
    });
    const out = new Map<string, Use>();
    const at = async (
      name: string,
      route: string,
      act: () => Promise<{ status: number; body?: unknown }>,
    ): Promise<void> => {
      let status = 0;
      let items = 0;
      const used = await ownRowsOf(stub, async () => {
        const answer = await act();
        status = answer.status;
        // A page's rows, each counted by its handler (countItems).
        const { body } = answer;
        const rows =
          typeof body === "object" && body !== null && "rows" in body
            ? body.rows
            : undefined;
        items = Array.isArray(rows) ? rows.length : 0;
      });
      out.set(name, { route, items, status, ...used });
    };
    const told = async (
      path: string,
      purpose: string,
      body: unknown,
    ): Promise<{ status: number }> => {
      const seal = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { kind: "service", purpose, for: MINE },
      });
      const res = await stub.fetch("https://repo" + path, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      await res.arrayBuffer();
      return { status: res.status };
    };
    await at("a goal's spend", "POST /spend/goal", () =>
      told("/spend/goal", "usage/goal", {
        ownerId: OWNER,
        chain: [],
        budgetId: MINE,
        issue: { number: 1 },
        microUsd: 300,
        at: 5,
      }),
    );
    await at("a goal here", "POST /goals", () =>
      told("/goals", "goal/issue", {
        ownerId: OWNER,
        chain: [],
        goal: { number: 1, setBy: OWNER, setByPerson: null },
        at: 5,
      }),
    );
    await at("a rule's spend", "POST /spend/rule", () =>
      told("/spend/rule", "usage/cause", {
        ownerId: OWNER,
        budgetId: MINE,
        kind: "mod",
        rule: "r0",
        microUsd: 2_000_000,
        at: 5,
      }),
    );
    await at("a budget used up", "POST /spend/spent", () =>
      told("/spend/spent", "usage/goal", {
        ownerId: OWNER,
        chain: [],
        budgetId: MINE,
        issue: { number: 1 },
        funded: 100,
      }),
    );
    await at("one issue's rows", "GET /spend", () =>
      readAs(stub, "?number=1&limit=200", OWNER),
    );
    await at("the largest rules' rows", "GET /spend/rules", () =>
      readAs(stub, "/rules?limit=200", OWNER),
    );
    return out;
  }

  it("holds each spend route within what it declares, beside few rows and many (#220)", async () => {
    const small = await measuredSpend(1);
    const large = await measuredSpend(1_000);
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
