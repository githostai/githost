// A public fork's merge-upstream (forks/merge-upstream), measured in the fork's own rows: a
// fast-forward with few or many packs listed in the fork, and few or the most the parent lends (all
// new to the fork, so each is listed). The parent's loan and the ledger's borrow are their own
// Domains' rows, left out (ownRowsOf).
import type { CodeAction, Granted } from "@githost/engine/contract";
import type { DurableObjectStub, SqlStorage } from "@cloudflare/workers-types";
import type { Principal } from "@githost/lib/claims";
import { reads } from "@githost/directory/d1";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import * as Acts from "../src/acts/acts.ts";
import { MAX_LENT_PACKS } from "../src/forks/forks.ts";
import { FORKS_ROUTES } from "../src/forks/forks-routes.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Tenant from "../src/repo/tenant-port.ts";
import { handleRepoService } from "../src/service.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { ownRowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const OWNER = 4521;
const LOGIN = "upstream-rows";

const owner: Principal = {
  kind: "user",
  id: OWNER,
  login: LOGIN,
  owner: null,
  chain: [],
  token: null,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: null,
};

/** A Tenant that reserves and settles everything. */
const tenant: Tenant.Port = {
  role: () => Promise.reject(new Error("an owner's writes ask no role")),
  roles: () => Promise.reject(new Error("no roles batch here")),
  standing: () => Promise.reject(new Error("no standing reads here")),
  reserve: async (_t, body) => ({
    ok: true,
    reservationId: "res-" + String(body.repoId),
  }),
  countImages: () => Promise.resolve(),
  chargeCi: () => Promise.resolve(),
  addAgentCi: () => Promise.resolve(),
  places: () => Promise.reject(new Error("no places here")),
  admitCi: () => Promise.resolve({ ok: true as const }),
  settle: async () => {},
  deliver: async (_t, b) => ({ acked: b.events.at(-1)?.seq ?? 0, refused: [] }),
  removeStatus: () => Promise.resolve(),
  audit: () => Promise.resolve(),
  isPublic: () => Promise.reject(new Error("no visibility read here")),
  unlist: () => Promise.resolve(),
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
};

const oid = (n: number): string => n.toString(16).padStart(40, "0");
const MAIN = oid(1);
const AHEAD = oid(2);
const MERGED = oid(3);

/** What the engine makes of the two: the parent's tip, or a merge commit (the fork diverged). */
type How = "fast-forward" | "merge";

function domain(repoId: number): DurableObjectStub<RepoDomain> {
  return env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
}

/** The repository a create (or a fork) made. */
async function service(path: string, body: unknown): Promise<number> {
  const claim = await testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: {
      kind: "service",
      purpose: "create",
      on: await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: owner,
      }),
    },
  });
  const res = await handleRepoService(
    new Request("https://repo" + path, {
      method: "POST",
      headers: {
        authorization: "Bearer " + claim,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
    env,
    { tenant },
  );
  expect(res.ok).toBe(true);
  const made: unknown = await res.json();
  const repoId =
    typeof made === "object" && made !== null && "repoId" in made
      ? made.repoId
      : undefined;
  if (typeof repoId !== "number") throw new Error("no repoId in the answer");
  return repoId;
}

/** `count` packs named `<prefix><i>`, listed at once. */
function listPacks(sql: SqlStorage, prefix: string, count: number): void {
  const packs = Array.from({ length: count }, (_, i) => ({
    key: prefix + String(i) + ".pack",
    objects: 10,
    bytes: 1000,
    duplicates: 0,
    agent: "pusher",
    cut: null,
    merged: null,
  }));
  PacksSql.insertPacks(
    sql,
    packs,
    PacksSql.select(sql).map((p) => p.key),
    Date.now(),
  );
}

/** The engine: merge-upstream's fast-forward to AHEAD, or its merge commit MERGED in a pack of its own. */
const engine = (base: Engine.Port, how: How): Engine.Port => ({
  ...base,
  code<T>(
    _granted: Granted,
    action: CodeAction,
    params: Engine.Params,
  ): Promise<Engine.Answer<T>> {
    const key = Reflect.get(params, "key");
    const value =
      action === "push-hooks"
        ? { refs: [{ ref: "refs/heads/main", changes: [] }] }
        : action === "merge" && how === "fast-forward"
          ? {
              oid: AHEAD,
              method: "fast-forward",
              conflicts: [],
              conflictsTotal: 0,
              rewritten: [],
            }
          : action === "merge" && typeof key === "string"
            ? {
                oid: MERGED,
                method: "merge",
                conflicts: [],
                conflictsTotal: 0,
                rewritten: [],
                pack: { key, objects: 3, bytes: 300 },
              }
            : undefined;
    if (value === undefined)
      return Promise.reject(new Error("unexpected engine call: " + action));
    // The caller's T is the answer of the action asked, which is what's given for it.
    return Promise.resolve({ ok: true, value } as Engine.Answer<T>);
  },
});

let made = 0;

/**
 * A public parent lending `lent` packs and its fork listing `listed` (the first of the parent's,
 * and its own), the parent's main moved on: the fork's rows for a fast-forward sync of main.
 */
async function sync(
  listed: number,
  lent: number,
  how: How = "fast-forward",
): Promise<{ read: number; written: number; packs: number }> {
  made += 1;
  const parentId = await service("/repos", {
    owner: { id: OWNER },
    name: "up-" + String(made),
    visibility: "public",
  });
  const write = { act: Acts.nobody, reason: "push" as const, session: null };
  await runInDurableObject(domain(parentId), (_i: RepoDomain, state) => {
    const sql = state.storage.sql;
    RefsSql.apply(
      sql,
      [{ name: "refs/heads/main", old: ZERO_OID, new: MAIN }],
      write,
      Date.now(),
      false,
    );
    listPacks(sql, `r${String(parentId)}/p`, 1);
  });
  const forkId = await service("/forks", {
    parent: { id: parentId },
    owner: { id: OWNER },
    name: "up-fork-" + String(made),
  });
  await runInDurableObject(domain(parentId), (_i: RepoDomain, state) => {
    const sql = state.storage.sql;
    RefsSql.apply(
      sql,
      [{ name: "refs/heads/main", old: MAIN, new: AHEAD }],
      write,
      Date.now(),
      false,
    );
    listPacks(sql, `r${String(parentId)}/q`, lent - 1);
  });
  await runInDurableObject(domain(forkId), (instance: RepoDomain, state) => {
    listPacks(state.storage.sql, `r${String(forkId)}/own`, listed - 1);
    const ports = instance.portsOf(reads(env.directory));
    instance.ports = { ...ports, tenant, engine: engine(ports.engine, how) };
    instance.context = undefined;
  });
  const auth =
    "Bearer " +
    (await testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: owner }));
  let status = 0;
  const rows = await ownRowsOf(domain(forkId), async () => {
    const res = await domain(forkId).fetch(
      "https://repo/forks/merge-upstream",
      {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify({ branch: "main" }),
      },
    );
    status = res.status;
    await res.body?.cancel();
  });
  expect(status).toBe(200);
  const after = await runInDurableObject(
    domain(forkId),
    (_i: RepoDomain, state) => ({
      main: RefsSql.select(state.storage.sql, "refs/heads/main")?.oid,
      packs: PacksSql.select(state.storage.sql).length,
    }),
  );
  expect(after.main).toBe(how === "merge" ? MERGED : AHEAD);
  return { ...rows, packs: after.packs };
}

it("forks/merge-upstream: a public fork's sync with 2 or 200 packs listed, and 2 or the most lent, within its rows", async () => {
  await applyDirectory(env.directory);
  await addAccount(env.directory, { id: OWNER, login: LOGIN });
  const rows = FORKS_ROUTES.find(
    (r) => r.method === "POST" && r.path === "/forks/merge-upstream",
  )?.rows;
  if (rows?.each === undefined)
    throw new Error("merge-upstream declares no rows each lent pack");
  const each = rows.each;
  const cases = [
    { listed: 2, lent: 2, how: "fast-forward" },
    { listed: 200, lent: 2, how: "fast-forward" },
    { listed: 2, lent: MAX_LENT_PACKS, how: "fast-forward" },
    { listed: 200, lent: MAX_LENT_PACKS, how: "fast-forward" },
    { listed: 2, lent: 2, how: "merge" },
    { listed: 200, lent: 2, how: "merge" },
  ] as const;
  for (const c of cases) {
    const used = await sync(c.listed, c.lent, c.how);
    // The fork lists every pack the parent lends that it didn't: all but the one it was made with.
    const fresh = c.lent - 1;
    expect(used.packs).toBe(c.listed + fresh + (c.how === "merge" ? 1 : 0));
    expect(fresh).toBeLessThanOrEqual(each.most);
    expect(used.read).toBeLessThanOrEqual(rows.read + each.read * fresh);
    expect(used.written).toBeLessThanOrEqual(
      rows.written + each.written * fresh,
    );
  }
});
