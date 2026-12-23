// A private repository's forks go with it, as GitHub's do (githost/githost#628): deleted with it, back with
// it, gone for good with it, and their people told, end to end between the repositories' own objects.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { reads } from "@githost/directory/d1";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import type { Principal } from "@githost/lib/claims";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import { beforeAll, describe, expect, it } from "vitest";
import * as AuditActs from "../src/audit/audit-acts.ts";
import type * as Forks from "../src/forks/forks.ts";
import { FORKS_ROUTES } from "../src/forks/forks-routes.ts";
import * as ForksSql from "../src/forks/forks-sql.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import * as RepoOps from "../src/repo/repo-ops.ts";
import * as RepoSql from "../src/repo/repo-sql.ts";
import type * as Tenant from "../src/repo/tenant-port.ts";
import { handleRepoService } from "../src/service.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { rowsIn, rowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const DAY = 24 * 3600_000;
let nextAccount = 62_800;

/** What a test sets of its world, and what it saw. */
interface World {
  /** Forks that can't be reached. */
  readonly unreached: Set<number>;
  /** Payers with no room for another repository. */
  readonly full: Set<number>;
  readonly told: { to: number; title: string }[];
}

const world = (): World => ({
  unreached: new Set(),
  full: new Set(),
  told: [],
});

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

const unused = (): Promise<never> => Promise.reject(new Error("unused"));

const tenantOf = (w: World): Tenant.Port => ({
  // Anybody asked about alone holds nothing here: whoever deletes and restores owns what they do it to.
  role: () =>
    Promise.resolve({
      role: null,
      inside: false,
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
    }),
  // Everybody asked about reads it.
  roles: (_t, body) =>
    Promise.resolve({
      roles: body.repos.flatMap((repoId) =>
        body.accounts.map((accountId) => ({
          repoId,
          accountId,
          role: "read" as const,
        })),
      ),
    }),
  standing: unused,
  reserve: (t, body) =>
    Promise.resolve(
      w.full.has(t)
        ? { ok: false, reason: "over-limit", message: "no room" }
        : { ok: true, reservationId: "res-" + String(body.repoId) },
    ),
  countImages: () => Promise.resolve(),
  chargeCi: () => Promise.resolve(),
  addAgentCi: () => Promise.resolve(),
  places: unused,
  admitCi: () => Promise.resolve({ ok: true as const }),
  settle: () => Promise.resolve(),
  deliver: (_t, b) =>
    Promise.resolve({ acked: b.events.at(-1)?.seq ?? 0, refused: [] }),
  removeStatus: () => Promise.resolve(),
  audit: () => Promise.resolve(),
  isPublic: () => Promise.resolve(true),
  unlist: () => Promise.resolve(),
  usage: unused,
  teamIds: () => Promise.resolve([]),
  startable: unused,
  expandTeams: () => Promise.resolve({ members: [], next: null }),
  teamMembers: () => Promise.resolve({ members: [], next: null }),
  // A deleted repository is asked about by its owner: the Tenant no longer lists it.
  approvers: (_t, _repoId, _except, ownerId) =>
    Promise.resolve(ownerId === undefined ? [] : [ownerId]),
  owns: () => Promise.resolve(false),
  madeBy: () => Promise.resolve(null),
  hasMember: async () => false,
  issueTypes: () => Promise.resolve([]),
});

const domain = (repoId: number): DurableObjectStub<RepoDomain> =>
  env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;

/** `act` in repository `repoId`, with the Worker's own ports but the Tenant's and the Inbox's. */
const within = <T>(
  w: World,
  repoId: number,
  act: (instance: RepoDomain, state: DurableObjectState) => Promise<T> | T,
): Promise<T> =>
  runInDurableObject(
    domain(repoId),
    async (instance: RepoDomain, state: DurableObjectState) => {
      instance.ports = undefined;
      const real = instance.portsOf(reads(env.directory));
      instance.ports = {
        ...real,
        tenant: tenantOf(w),
        forks: {
          ...real.forks,
          parentTold: (id, told) =>
            w.unreached.has(id)
              ? Promise.reject(new Error("can't be reached"))
              : real.forks.parentTold(id, told),
        },
        inbox: {
          deliver: (to, body) => {
            for (const e of body.events)
              if (
                e.type === "inbox/delivery" &&
                e.delivery.subject.type === "AccountNotice"
              )
                w.told.push({ to, title: e.delivery.subject.title });
            return Promise.resolve({
              acked: body.events.at(-1)?.seq ?? 0,
              refused: [],
            });
          },
        },
      };
      instance.context = undefined;
      return act(instance, state);
    },
  );

/** Every queue here run until nothing's due, the parent's first, as many times as word takes to go round. */
async function settle(w: World, ...repoIds: readonly number[]): Promise<void> {
  for (let i = 0; i < 6; i++)
    for (const repoId of repoIds)
      await within(w, repoId, async (instance, state) => {
        const { sql } = state.storage;
        if (
          sql
            .exec("SELECT 1 FROM sqlite_master WHERE name = 'actor_queue'")
            .toArray().length === 0
        )
          return;
        sql.exec(
          "UPDATE actor_queue SET scheduled = 0 WHERE type != 'repo/purge'",
        );
        await instance.alarm();
      });
}

const stateOf = (w: World, repoId: number): Promise<string> =>
  within(w, repoId, (_i, state) => {
    const made = state.storage.sql
      .exec("SELECT 1 FROM sqlite_master WHERE name = 'repo'")
      .toArray();
    return made.length === 0
      ? "none"
      : (RepoSql.select(state.storage.sql)?.state ?? "none");
  });

interface Person {
  readonly id: number;
  readonly login: string;
}

async function person(login: string): Promise<Person> {
  const id = nextAccount++;
  const named = `${login}${String(id)}`;
  await addAccount(env.directory, { id, login: named });
  return { id, login: named };
}

const seal = (p: Person): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: user(p.id, p.login),
  });

async function make(
  w: World,
  path: string,
  by: Person,
  body: unknown,
): Promise<number> {
  const res = await handleRepoService(
    new Request("https://repo" + path, {
      method: "POST",
      headers: {
        authorization:
          "Bearer " +
          (await testSeal({
            iss: "api",
            key: TEST_KEYS.apiPrivate,
            sub: { kind: "service", purpose: "create", on: await seal(by) },
          })),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
    env,
    { tenant: tenantOf(w) },
  );
  const made = await res.json<{ repoId: number }>();
  expect(made).toHaveProperty("repoId");
  return made.repoId;
}

const send = async (
  w: World,
  repoId: number,
  method: string,
  path: string,
  by: Person,
): Promise<Response> => {
  await within(w, repoId, () => undefined);
  return domain(repoId).fetch("https://repo" + path, {
    method,
    headers: { authorization: "Bearer " + (await seal(by)) },
  });
};

/**
 * A repository of `host`'s forked by `ines`. A private one's forks are its readers', and the harness has no
 * Tenant to say who reads it, so it's forked while public, then both are made what the test asks.
 */
async function forked(
  w: World,
  parentVisibility: "private" | "public",
  forkVisibility: "private" | "public",
): Promise<{
  host: Person;
  ines: Person;
  parent: number;
  fork: number;
}> {
  const [host, ines] = [await person("harbor"), await person("ines")];
  const parent = await make(w, "/repos", host, {
    owner: { id: host.id },
    name: "host",
    visibility: "public",
  });
  await settle(w, parent);
  const fork = await make(w, "/forks", ines, {
    parent: { id: parent },
    owner: { id: ines.id },
    name: "harbor",
  });
  await settle(w, parent, fork);
  await reveal(w, parent, parentVisibility);
  await reveal(w, fork, forkVisibility);
  return { host, ines, parent, fork };
}

const reveal = (w: World, repoId: number, visibility: string): Promise<void> =>
  within(w, repoId, (instance, state) => {
    const context = instance.initContext(reads(env.directory));
    if (context === undefined) throw new Error("no repository");
    AuditActs.byNobody(context, { now: Date.now() }, () => {
      state.storage.sql.exec("UPDATE repo SET visibility = ?", visibility);
    });
    instance.context = undefined;
  });

const heardBy = (w: World, p: Person): string[] =>
  w.told.filter((t) => t.to === p.id).map((t) => t.title);

beforeAll(() => applyDirectory(env.directory));

describe("a private repository's forks", () => {
  it("go with it and come back with it, and their owner hears why, until when and whom to ask", async () => {
    const w = world();
    const { host, ines, parent, fork } = await forked(w, "private", "private");
    expect((await send(w, parent, "DELETE", "/", host)).status).toBe(204);
    await settle(w, parent, fork);
    expect(await stateOf(w, fork)).toBe("deleted");
    const windows = await Promise.all(
      [parent, fork].map((id) =>
        within(
          w,
          id,
          (_i, s) => RepoSql.selectDeletion(s.storage.sql)?.restorableUntil,
        ),
      ),
    );
    expect(windows[1]).toBe(windows[0]);
    const [why, ...rest] = heardBy(w, ines);
    expect(rest).toEqual([]);
    expect(why).toContain(
      `${ines.login}/harbor was deleted with ${host.login}/host`,
    );
    expect(why).toContain(`so ask ${host.login} if you need it`);

    // It isn't its owner's to bring back alone, and whoever deleted the parent has no say over it.
    const alone = await send(w, fork, "POST", "/restore", ines);
    expect(alone.status).toBe(409);
    expect(await alone.json()).toMatchObject({ type: "parent-deleted" });
    expect((await send(w, fork, "POST", "/restore", host)).status).toBe(404);

    expect((await send(w, parent, "POST", "/restore", host)).status).toBe(200);
    await settle(w, parent, fork);
    expect(await stateOf(w, fork)).toBe("live");
    expect(heardBy(w, ines).at(-1)).toContain(
      `${ines.login}/harbor is back, with ${host.login}/host`,
    );
    // Neither names whoever did it to the parent: its webhooks say who from this (deliveryBody's `sender`).
    const byWhom = await within(w, fork, (_i, st) =>
      st.storage.sql
        .exec(
          "SELECT type, actor_id FROM repo_events WHERE type IN ('repo.deleted', 'repo.restored') ORDER BY seq",
        )
        .toArray(),
    );
    expect(byWhom).toEqual([
      { type: "repo.deleted", actor_id: null },
      { type: "repo.restored", actor_id: null },
    ]);
    // Deleted by its own owner since, it's theirs to restore.
    await send(w, fork, "DELETE", "/", ines);
    await settle(w, fork);
    expect((await send(w, fork, "POST", "/restore", ines)).status).toBe(200);
  });

  it("go for good at the same moment it does, and their owner hears", async () => {
    const w = world();
    const { host, ines, parent, fork } = await forked(w, "private", "private");
    await send(w, parent, "DELETE", "/", host);
    await settle(w, parent, fork);
    // As the page that asks before deleting it for good does: with the person's own seal.
    const going = await send(w, parent, "GET", "/forks/going", host);
    expect(going.status).toBe(200);
    expect(await going.json<Forks.Going>()).toEqual({
      count: 1,
      more: false,
      first: [fork],
      visibility: "private",
    });
    expect((await send(w, parent, "POST", "/purge", host)).status).toBe(202);
    await settle(w, parent, fork);
    expect(["deleting", "none"]).toContain(await stateOf(w, fork));
    expect(heardBy(w, ines).at(-1)).toContain(
      `${ines.login}/harbor is gone for good, with ${host.login}/host`,
    );
  });

  it("stay when they're public, and a public repository's private forks stay too", async () => {
    for (const [ofParent, ofFork] of [
      ["private", "public"],
      ["public", "private"],
    ] as const) {
      const w = world();
      const { host, ines, parent, fork } = await forked(w, ofParent, ofFork);
      await send(w, parent, "DELETE", "/", host);
      await settle(w, parent, fork);
      expect(await stateOf(w, fork)).toBe("live");
      // Made private since: it isn't its parent's to take when that goes for good.
      await reveal(w, fork, "private");
      await send(w, parent, "POST", "/purge", host);
      await settle(w, parent, fork);
      expect(await stateOf(w, fork)).toBe("live");
      expect(heardBy(w, ines)).toEqual([]);
    }
  });

  it("hear of the deletion before the purge that follows it at once, and one that never heard of a deletion stays", async () => {
    const w = world();
    const { host, ines, parent, fork } = await forked(w, "private", "private");
    await send(w, parent, "DELETE", "/", host);
    expect((await send(w, parent, "POST", "/purge", host)).status).toBe(202);
    await settle(w, parent, fork);
    expect(["deleting", "none"]).toContain(await stateOf(w, fork));
    expect(heardBy(w, ines).at(-1)).toContain("is gone for good");

    // Its parent was deleted before githost told forks: nothing here goes for good unwarned.
    const old = await forked(w, "private", "private");
    await send(w, old.parent, "DELETE", "/", old.host);
    await within(w, old.parent, (_i, state) => {
      state.storage.sql.exec(
        "DELETE FROM actor_queue WHERE type = 'forks/tell-forks'",
      );
    });
    await send(w, old.parent, "POST", "/purge", old.host);
    await settle(w, old.parent, old.fork);
    expect(await stateOf(w, old.fork)).toBe("live");
    expect(heardBy(w, old.ines)).toEqual([]);
  });

  it("keep their own window when their owner deleted them, and they first hear of their parent as it's purged", async () => {
    const w = world();
    const { host, ines, parent, fork } = await forked(w, "private", "private");
    await send(w, fork, "DELETE", "/", ines);
    await settle(w, fork);
    await send(w, parent, "DELETE", "/", host);
    await within(w, parent, (_i, state) => {
      state.storage.sql.exec(
        "DELETE FROM actor_queue WHERE type = 'forks/tell-forks'",
      );
    });
    await send(w, parent, "POST", "/purge", host);
    await settle(w, parent, fork);
    expect(await stateOf(w, fork)).toBe("deleted");
    expect((await send(w, fork, "POST", "/restore", ines)).status).toBe(200);
  });

  it("hear that it was restored though it's public and deleted again by then", async () => {
    const w = world();
    const { host, parent, fork } = await forked(w, "private", "private");
    await send(w, parent, "DELETE", "/", host);
    await settle(w, parent, fork);
    w.unreached.add(fork);
    expect((await send(w, parent, "POST", "/restore", host)).status).toBe(200);
    await settle(w, parent);
    await reveal(w, parent, "public");
    expect((await send(w, parent, "DELETE", "/", host)).status).toBe(204);
    await settle(w, parent);
    expect(await stateOf(w, fork)).toBe("deleted");
    w.unreached.clear();
    await settle(w, parent, fork);
    expect(await stateOf(w, fork)).toBe("live");
  });

  it("don't wait for one that can't be reached, and its parent's packs do", async () => {
    const w = world();
    const { host, parent, fork } = await forked(w, "private", "private");
    await reveal(w, parent, "public");
    const omar = await person("omar");
    const second = await make(w, "/forks", omar, {
      parent: { id: parent },
      owner: { id: omar.id },
      name: "harbor",
    });
    await settle(w, second);
    await reveal(w, parent, "private");
    await reveal(w, second, "private");
    w.unreached.add(fork);
    await send(w, parent, "DELETE", "/", host);
    await send(w, parent, "POST", "/purge", host);
    await settle(w, parent, fork, second);
    expect(await stateOf(w, fork)).toBe("live");
    expect(["deleting", "none"]).toContain(await stateOf(w, second));
    expect(await stateOf(w, parent)).toBe("deleting");
    // Reached at last, it hears of the deletion, then of the purge.
    w.unreached.clear();
    await settle(w, parent, fork);
    await settle(w, parent, fork);
    expect(["deleting", "none"]).toContain(await stateOf(w, fork));
  });

  it("find whose open work they hold without reading every closed issue's", async () => {
    const w = world();
    const { fork } = await forked(w, "private", "private");
    const read = await within(w, fork, async (_i, state) => {
      const { sql } = state.storage;
      state.storage.transactionSync(() => {
        for (let n = 1; n <= 600; n++) {
          sql.exec(
            "INSERT INTO issue_numbers (number, kind, at) VALUES (?, 'issue', 1)",
            n,
          );
          sql.exec(
            "INSERT INTO issues (number, title, author_id, author_relation, state, created_at, updated_at) VALUES (?, 't', 7, 'none', ?, 1, 1)",
            n,
            n > 595 ? "open" : "closed",
          );
          sql.exec(
            "INSERT INTO issue_assignees (number, account_id, act) VALUES (?, ?, 0)",
            n,
            1000 + n,
          );
        }
      });
      let ids: number[] = [];
      const used = await rowsIn(sql, () => {
        ids = IssuesSql.selectWithOpenWork(sql, 50);
        return Promise.resolve();
      });
      return { ids, read: used.read };
    });
    expect(read.ids).toEqual([7, 1596, 1597, 1598, 1599, 1600]);
    expect(read.read).toBeLessThan(60);
  });

  it("stay deleted when their own owner deleted them first, and go for good if it does", async () => {
    const w = world();
    const { host, ines, parent, fork } = await forked(w, "private", "private");
    await send(w, fork, "DELETE", "/", ines);
    await settle(w, fork);
    await send(w, parent, "DELETE", "/", host);
    await settle(w, parent, fork);
    expect((await send(w, fork, "POST", "/restore", ines)).status).toBe(409);
    await send(w, parent, "POST", "/restore", host);
    await settle(w, parent, fork);
    expect(await stateOf(w, fork)).toBe("deleted");
    expect(heardBy(w, ines)).toEqual([]);
    // Its parent back, it's its owner's to restore again; its parent gone for good, it goes too.
    await send(w, parent, "DELETE", "/", host);
    await settle(w, parent, fork);
    await send(w, parent, "POST", "/purge", host);
    await settle(w, parent, fork);
    expect(["deleting", "none"]).toContain(await stateOf(w, fork));
    expect(heardBy(w, ines)).toHaveLength(1);
  });

  it("wait for room when their owner's plan is full, with a week at least to make some", async () => {
    const w = world();
    const { host, ines, parent, fork } = await forked(w, "private", "private");
    await send(w, parent, "DELETE", "/", host);
    await settle(w, parent, fork);
    // The window's last hour, on both sides.
    const soon = Date.now() + 3600_000;
    for (const id of [parent, fork])
      await within(w, id, (_i, state) => {
        state.storage.sql.exec(
          "UPDATE repo_deletion SET restorable_until = ?",
          soon,
        );
      });
    await env.directory
      .prepare("UPDATE repos SET at = ? WHERE id IN (?, ?)")
      .bind(soon - RESTORE_WINDOW_MS, parent, fork)
      .run();
    w.full.add(ines.id);
    await send(w, parent, "POST", "/restore", host);
    await settle(w, parent, fork);
    expect(await stateOf(w, fork)).toBe("deleted");
    expect(heardBy(w, ines).at(-1)).toContain("plan has no room");
    const until = await within(
      w,
      fork,
      (_i, state) =>
        RepoSql.selectDeletion(state.storage.sql)?.restorableUntil ?? 0,
    );
    expect(until).toBeGreaterThan(Date.now() + 6 * DAY);
    // Its owner's list of deleted repositories says the same day.
    const listed = await env.directory
      .prepare("SELECT at FROM repos WHERE id = ?")
      .bind(fork)
      .first<{ at: number }>();
    expect((listed?.at ?? 0) + RESTORE_WINDOW_MS).toBe(until);
    w.full.clear();
    expect((await send(w, fork, "POST", "/restore", ines)).status).toBe(200);
  });

  it("aren't purged by their own clock, nor by a telling that arrives late", async () => {
    const w = world();
    const { host, parent, fork } = await forked(w, "private", "private");
    await send(w, parent, "DELETE", "/", host);
    await settle(w, parent, fork);
    // The window is over here, and its parent's word hasn't come: it may be that it's back.
    await within(w, fork, async (instance, state) => {
      state.storage.sql.exec("UPDATE repo_deletion SET restorable_until = 1");
      state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
      await instance.alarm();
    });
    expect(await stateOf(w, fork)).toBe("deleted");
    const told = await within(w, fork, (_i, state) =>
      ForksSql.selectParentTold(state.storage.sql),
    );
    await send(w, parent, "POST", "/restore", host);
    await settle(w, parent, fork);
    expect(await stateOf(w, fork)).toBe("live");
    const late = await within(w, parent, (instance) =>
      instance.portsOf(reads(env.directory)).forks.parentTold(fork, {
        parentId: parent,
        ownerId: host.id,
        name: "host",
        stands: "deleted",
        seq: told?.seq ?? 0,
        until: Date.now() + DAY,
      }),
    );
    expect(late).toEqual({ goes: false });
    expect(await stateOf(w, fork)).toBe("live");
  });
});

/** The parent's organization, as its Tenant tells it (org-stands-actor.ts): deleted by `by`, or restored. */
async function orgStands(
  w: World,
  parent: number,
  stands: Forks.OwnerStands,
  status = 204,
): Promise<void> {
  await within(w, parent, () => undefined);
  const res = await domain(parent).fetch("https://repo/forks/owner-stands", {
    method: "POST",
    headers: {
      authorization:
        "Bearer " +
        (await testSeal({
          iss: "repo",
          key: TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose: "roles", anonymous: true },
        })),
      "content-type": "application/json",
    },
    body: JSON.stringify(stands),
  });
  expect(res.status).toBe(status);
}

describe("a deleted organization's private repositories' forks (githost/githost#862)", () => {
  const until = Date.UTC(2027, 2, 22, 21);
  const deleted = (
    org: Person,
    by: Person | { readonly id: number },
    at = 1_000,
  ): Forks.OwnerStands => ({
    org: org.id,
    at,
    deletion: { by: by.id, until },
  });

  it("go with it and come back with it, though the repository itself stays as it was, and their owner hears whom to ask", async () => {
    const w = world();
    const { host, ines, parent, fork } = await forked(w, "private", "private");
    const mona = await person("mona");
    await orgStands(w, parent, deleted(host, mona));
    await settle(w, parent, fork);
    expect(await stateOf(w, parent)).toBe("live");
    expect(await stateOf(w, fork)).toBe("deleted");
    expect(
      await within(
        w,
        fork,
        (_i, s) => RepoSql.selectDeletion(s.storage.sql)?.restorableUntil,
      ),
    ).toBe(until);
    const it = `${ines.login}/harbor`;
    expect(heardBy(w, ines)).toEqual([
      `${it} was deleted along with ${host.login}/host, the private repository it was forked from, when ${mona.login} deleted the ${host.login} organization. ${it} comes back if an owner restores ${host.login} by March 22, 2027. If you need it, ask ${mona.login}.`,
    ]);
    const alone = await send(w, fork, "POST", "/restore", ines);
    expect(alone.status).toBe(409);

    // Told again, as after an answer that was lost, nothing more happens.
    await orgStands(w, parent, deleted(host, mona));
    await settle(w, parent, fork);
    expect(heardBy(w, ines)).toHaveLength(1);

    await orgStands(w, parent, { org: host.id, at: 2_000, deletion: null });
    await settle(w, parent, fork);
    expect(await stateOf(w, fork)).toBe("live");
    expect(heardBy(w, ines).at(-1)).toBe(
      `${it} is back: ${host.login} was restored, and with it ${host.login}/host, the private repository it was forked from.`,
    );
    // A telling that comes late changes nothing.
    await orgStands(w, parent, deleted(host, mona));
    await settle(w, parent, fork);
    expect(await stateOf(w, fork)).toBe("live");

    // The repository's own deletion after it is heard too: its number is above the organization's.
    await send(w, parent, "DELETE", "/", host);
    await settle(w, parent, fork);
    expect(await stateOf(w, fork)).toBe("deleted");
    await send(w, parent, "POST", "/restore", host);
    await settle(w, parent, fork);
    expect(await stateOf(w, fork)).toBe("live");
    // And the organization's again, with no event here since.
    await orgStands(w, parent, deleted(host, mona, 3_000));
    await settle(w, parent, fork);
    expect(await stateOf(w, fork)).toBe("deleted");
  });

  it("wait for it past their own window, and go for good when it does", async () => {
    const w = world();
    const { host, ines, parent, fork } = await forked(w, "private", "private");
    await orgStands(w, parent, deleted(host, { id: 987_654 }));
    await settle(w, parent, fork);
    // Whoever deleted it has no account any more.
    expect(heardBy(w, ines).at(-1)).toContain(
      `when the ${host.login} organization was deleted.`,
    );
    expect(heardBy(w, ines).at(-1)).toContain(`ask an owner of ${host.login}.`);
    await within(w, fork, async (instance, state) => {
      state.storage.sql.exec("UPDATE repo_deletion SET restorable_until = 1");
      state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
      await instance.alarm();
    });
    expect(await stateOf(w, fork)).toBe("deleted");
    // The organization's removal takes each repository as its own deletion and purge.
    await send(w, parent, "DELETE", "/", host);
    await send(w, parent, "POST", "/purge", host);
    await settle(w, parent, fork);
    expect(["deleting", "none"]).toContain(await stateOf(w, fork));
    expect(heardBy(w, ines).at(-1)).toBe(
      `${ines.login}/harbor is gone for good, with ${host.login}/host, the private repository it was forked from. Nobody restored ${host.login} in time.`,
    );
  });

  it("hear its organization's name when an agent's repository goes for good, not the agent's", async () => {
    const w = world();
    const { host, ines, parent, fork } = await forked(w, "private", "private");
    await orgStands(w, parent, deleted(host, host));
    await settle(w, parent, fork);
    await send(w, parent, "DELETE", "/", host);
    await settle(w, parent, fork);
    await within(w, parent, (instance, state) => {
      const context = instance.initContext(reads(env.directory));
      if (context === undefined) throw new Error("no repository");
      const now = Date.now();
      AuditActs.byNobody(context, { now }, () => {
        state.storage.sql.exec("UPDATE repo SET owner_id = ?", 2 ** 30 + 863);
        const current = RepoSql.select(state.storage.sql);
        if (current === undefined) throw new Error("no repository");
        context.entity = current;
        return RepoOps.beginPurge(context, null, now);
      });
      instance.context = undefined;
    });
    await settle(w, parent, fork);
    expect(heardBy(w, ines).at(-1)).toContain(
      `Nobody restored ${host.login} in time.`,
    );
  });

  it("don't hear of it from one deleted by itself just before, which keeps no word of it", async () => {
    const w = world();
    const { host, ines, parent, fork } = await forked(w, "private", "private");
    // Its Tenant hasn't heard of its own deletion yet, so the walk still finds it.
    await send(w, parent, "DELETE", "/", host);
    await orgStands(w, parent, deleted(host, host), 404);
    await settle(w, parent, fork);
    await send(w, parent, "POST", "/purge", host);
    await settle(w, parent, fork);
    expect(heardBy(w, ines)).toHaveLength(2);
    expect(heardBy(w, ines).join(" ")).not.toContain("organization");
    expect(heardBy(w, ines).join(" ")).not.toContain("Nobody restored");
  });

  it("stay when they're public, when the repository is, when they live in it too, and when it's restored though they never heard it was deleted", async () => {
    for (const [ofParent, ofFork] of [
      ["private", "public"],
      ["public", "private"],
    ] as const) {
      const w = world();
      const { host, ines, parent, fork } = await forked(w, ofParent, ofFork);
      await orgStands(w, parent, deleted(host, host));
      await settle(w, parent, fork);
      expect(await stateOf(w, fork)).toBe("live");
      expect(heardBy(w, ines)).toEqual([]);
    }
    const w = world();
    const { host, ines, parent, fork } = await forked(w, "private", "private");
    await orgStands(w, parent, { org: host.id, at: 500, deletion: null });
    await settle(w, parent, fork);
    // An organization that's the fork's own payer, though one of its agents owns the fork.
    await within(w, fork, (instance, state) => {
      const context = instance.initContext(reads(env.directory));
      if (context === undefined) throw new Error("no repository");
      AuditActs.byNobody(context, { now: Date.now() }, () => {
        state.storage.sql.exec("UPDATE repo SET owner_id = ?", 2 ** 30 + 862);
      });
      instance.context = undefined;
    });
    await orgStands(w, parent, deleted(ines, host));
    await settle(w, parent, fork);
    expect(await stateOf(w, fork)).toBe("live");
    expect(heardBy(w, ines)).toEqual([]);
  });

  it("bring back a fork of theirs that lives in the organization, whichever hears first", async () => {
    for (const first of ["fork", "inside"] as const) {
      const w = world();
      const { host, ines, parent, fork } = await forked(w, "private", "public");
      const inside = await make(w, "/forks", host, {
        parent: { id: fork },
        owner: { id: host.id },
        name: "again",
      });
      await settle(w, fork, inside);
      await reveal(w, fork, "private");
      await reveal(w, inside, "private");
      const order =
        first === "fork" ? [parent, fork, inside] : [inside, fork, parent];
      // The walk tells what's listed: the one inside too, unless it went with its parent already.
      const tell = async (stands: Forks.OwnerStands): Promise<void> => {
        for (const id of order)
          if (id !== fork && (await stateOf(w, id)) === "live") {
            await orgStands(w, id, stands);
            await settle(w, ...order);
          }
      };
      await tell(deleted(host, host));
      expect(await stateOf(w, fork)).toBe("deleted");
      expect(await stateOf(w, inside)).toBe("deleted");
      await tell({ org: host.id, at: 2_000, deletion: null });
      expect(await stateOf(w, fork)).toBe("live");
      expect(await stateOf(w, inside)).toBe("live");
      // It names the fork it was made from, which its people know, and not the organization.
      expect(heardBy(w, host).at(-1)).toContain(
        `is back, with ${ines.login}/harbor`,
      );
    }
  });

  it("is told within the rows its route declares", async () => {
    const w = world();
    const { host, parent } = await forked(w, "private", "private");
    await within(w, parent, () => undefined);
    const used = await rowsOf(domain(parent), () =>
      orgStands(w, parent, deleted(host, host)),
    );
    const route = FORKS_ROUTES.find((r) => r.path === "/forks/owner-stands");
    console.log(`POST /forks/owner-stands: ${JSON.stringify(used)}`);
    expect(used.read).toBeLessThanOrEqual(route?.rows?.read ?? 0);
    expect(used.written).toBeLessThanOrEqual(route?.rows?.written ?? 0);
  });
});

/** The organization's Tenant, listing nothing, with the mark given. */
async function tenantSaying(
  org: Person,
  mark: { readonly at: number; readonly until: number } | null,
): Promise<void> {
  const post = async (
    method: string,
    path: string,
    purpose: string,
    body: unknown,
  ): Promise<void> => {
    const res = await env.TenantDomain.getByName("t" + String(org.id)).fetch(
      "https://repo" + path,
      {
        method,
        headers: {
          authorization:
            "Bearer " +
            (await testSeal({
              iss: "auth",
              key: TEST_KEYS.authPrivate,
              sub: { kind: "service", purpose, anonymous: true },
            })),
          ...(body === null ? {} : { "content-type": "application/json" }),
        },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
      },
    );
    expect(res.status).toBeLessThan(300);
    await res.body?.cancel();
  };
  await post("DELETE", "/", "delete", null);
  await post("POST", "/", "construct", {
    tenantId: org.id,
    kind: "Organization",
    firstOwner: null,
    ownerless: true,
  });
  await post("POST", "/replication/deliver", "replication", {
    stream: { kind: "account", id: org.id },
    events: [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: org.id,
        login: org.login,
        kind: "Organization",
        ownerId: null,
        name: org.login,
      },
      {
        type: "account/deletion",
        seq: 2,
        at: 1,
        accountId: org.id,
        deletion: mark === null ? null : { ...mark, by: org.id },
      },
    ],
  });
}

/** The organization's Account tells a repository to go for good (auth's deletion-end.ts). */
async function goWithOrg(
  w: World,
  repoId: number,
  body: { readonly org: number; readonly at: number },
): Promise<{ readonly status: number; readonly answer: unknown }> {
  await within(w, repoId, () => undefined);
  const res = await domain(repoId).fetch("https://repo/org-removed", {
    method: "POST",
    headers: {
      authorization:
        "Bearer " +
        (await testSeal({
          iss: "auth",
          key: TEST_KEYS.authPrivate,
          sub: { kind: "service", purpose: "org-removed", for: body.org },
        })),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const said: unknown = await res.json();
  return { status: res.status, answer: Reflect.get(Object(said), "answer") };
}

describe("a repository whose organization is removed for good (githost/githost#862)", () => {
  const over = { at: 1_000, until: 2_000 };

  it("stays unless its own Tenant says that this deletion is over", async () => {
    const w = world();
    const { host, parent } = await forked(w, "private", "private");
    const told = { org: host.id, at: over.at };
    const stays = async (): Promise<void> => {
      expect((await goWithOrg(w, parent, told)).status).toBe(409);
      expect(await stateOf(w, parent)).toBe("live");
    };
    // No Tenant to agree; one whose organization stands; one deleted again since; and one with time left.
    await stays();
    await tenantSaying(host, null);
    await stays();
    await tenantSaying(host, { at: 1_500, until: 2_500 });
    await stays();
    await tenantSaying(host, { at: over.at, until: Date.now() + DAY });
    await stays();
    // Another account pays for it now.
    await tenantSaying(host, over);
    await within(w, parent, (instance, state) => {
      const context = instance.initContext(reads(env.directory));
      if (context === undefined) throw new Error("no repository");
      AuditActs.byNobody(context, { now: Date.now() }, () => {
        state.storage.sql.exec("UPDATE repo SET tenant_id = ?", host.id + 1);
      });
      instance.context = undefined;
    });
    expect(await goWithOrg(w, parent, told)).toEqual({
      status: 200,
      answer: "not-its",
    });
    expect(await stateOf(w, parent)).toBe("live");
  });

  it("goes in one act, by nobody, and takes the fork that went with it, whose owner hears once more", async () => {
    const w = world();
    const { host, ines, parent, fork } = await forked(w, "private", "private");
    await orgStands(w, parent, {
      org: host.id,
      at: over.at,
      deletion: { by: host.id, until: over.until },
    });
    await settle(w, parent, fork);
    await tenantSaying(host, over);
    const told = { org: host.id, at: over.at };
    expect(await goWithOrg(w, parent, told)).toEqual({
      status: 200,
      answer: "going",
    });
    // Told again, as the job does until it's gone, nothing more happens.
    expect(await goWithOrg(w, parent, told)).toEqual({
      status: 200,
      answer: "going",
    });
    const events = await within(w, parent, (_i, s) =>
      s.storage.sql
        .exec(
          "SELECT type, actor_id FROM repo_events WHERE type IN ('repo.deleted', 'repo.purged') ORDER BY seq",
        )
        .toArray(),
    );
    expect(events).toEqual([
      { type: "repo.deleted", actor_id: null },
      { type: "repo.purged", actor_id: null },
    ]);
    await settle(w, parent, fork);
    expect(["deleting", "none"]).toContain(await stateOf(w, fork));
    expect(heardBy(w, ines)).toHaveLength(2);
    expect(heardBy(w, ines)[1]).toContain(`Nobody restored ${host.login}`);
  });

  it("leaves a fork that never heard the organization was deleted, and goes though it was deleted by itself", async () => {
    const w = world();
    const { host, ines, parent, fork } = await forked(w, "private", "private");
    await tenantSaying(host, over);
    const told = { org: host.id, at: over.at };
    expect((await goWithOrg(w, parent, told)).answer).toBe("going");
    await settle(w, parent, fork);
    expect(await stateOf(w, fork)).toBe("live");
    expect(heardBy(w, ines)).toEqual([]);

    const second = await forked(w, "private", "private");
    await tenantSaying(second.host, over);
    await send(w, second.parent, "DELETE", "/", second.host);
    expect(
      (await goWithOrg(w, second.parent, { ...told, org: second.host.id }))
        .answer,
    ).toBe("going");
    expect(["deleting", "none"]).toContain(await stateOf(w, second.parent));
  });
});
