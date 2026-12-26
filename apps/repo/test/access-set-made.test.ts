// What an agent is given as another agent makes it (reach/made-copy), in a Tenant whose agents hold
// rows of their own: what its maker holds, however it holds it, on the repositories its making named, with the limits
// it and the agents above it are held to, so it has no more once they retire.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { creatorPath } from "@githost/lib/creator-path";
import { AGENT_IDS, isAgentId } from "@githost/directory/read";
import * as AuditSql from "@githost/lib/audit-sql";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { describe, expect, it } from "vitest";
import type { MadeCopyMessage } from "../src/tenant/reach/access-set-ops.ts";
import * as ReachSql from "../src/tenant/reach/reach-sql.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { service, TABLES, tenant } from "./access-set/made-up.ts";
import { applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const PERSON = 11;
/** Made by the person, then by it, then the new one. */
const [TOP, MAKER, NEW] = [AGENT_IDS + 101, AGENT_IDS + 102, AGENT_IDS + 103];
const DOCS = '["refs/heads/docs/*"]';

type Role = Reach.Role;
interface Held {
  readonly on: number;
  readonly who: number;
  readonly role: Role;
  readonly refs?: string;
}

interface World {
  readonly rows?: readonly Held[];
  readonly all?: Readonly<Record<number, Role>>;
  readonly out?: readonly (readonly [repoId: number, who: number])[];
  /** Repositories taken from an agent whose cascade hasn't run: what was given before is under it. */
  readonly withdrawn?: readonly (readonly [repoId: number, who: number])[];
  /** The other Tenants its maker has a place at, as its home hears. */
  readonly places?: readonly number[];
  /** The repositories the new agent is given. */
  readonly names: "all" | readonly number[];
  readonly repos: readonly number[];
  /** The audit log keeps what the new agent is given, though not what was there before. */
  readonly logged?: true;
}

const chainOf = (id: number): number[] =>
  id === TOP ? [PERSON] : id === MAKER ? [TOP, PERSON] : [MAKER, TOP, PERSON];

let tenants = 800;

/** The person's agents and what they hold, in a Tenant of `owner`'s. */
async function world(w: World, owner: "home" | "elsewhere") {
  const id = ++tenants;
  const stub = await tenant(id, "User");
  const pathOf = (who: number): string =>
    creatorPath(owner === "home" ? id : PERSON, chainOf(who), who, isAgentId);
  await runInDurableObject(
    stub,
    (_: TenantDomain, state: DurableObjectState) => {
      const { sql } = state.storage;
      const triggers = sql
        .exec<{ name: string; made: string }>(
          "SELECT name, sql AS made FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN (SELECT value FROM json_each(?))",
          JSON.stringify([...TABLES, "agent_all"]),
        )
        .toArray();
      for (const { name } of triggers) sql.exec("DROP TRIGGER " + name);
      for (const repoId of w.repos)
        sql.exec(
          "INSERT INTO repos (repo_id, name, owner_id, visibility) VALUES (?, ?, ?, 'private')",
          repoId,
          "r" + String(repoId),
          id,
        );
      // Elsewhere, this Tenant knows none of them.
      if (owner === "home")
        for (const who of [TOP, MAKER, NEW]) {
          sql.exec(
            "INSERT INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES (?, ?, 'Bot', '', ?, ?)",
            who,
            "a" + String(who),
            id,
            JSON.stringify(chainOf(who)),
          );
          sql.exec(
            "INSERT INTO agent_standing (account_id, version, state) VALUES (?, 1, 'live')",
            who,
          );
        }
      for (const row of w.rows ?? [])
        sql.exec(
          "INSERT INTO access (repo_id, account_id, role, refs, creator_path, given_at) VALUES (?, ?, ?, ?, ?, 1)",
          row.on,
          row.who,
          row.role,
          row.refs ?? null,
          pathOf(row.who),
        );
      for (const [who, role] of Object.entries(w.all ?? {}))
        sql.exec(
          "INSERT INTO agent_all (account_id, role, creator_path, given_at) VALUES (?, ?, ?, 1)",
          Number(who),
          role,
          pathOf(Number(who)),
        );
      for (const [repoId, who] of w.out ?? [])
        sql.exec(
          "INSERT INTO shut_out (repo_id, account_id) VALUES (?, ?)",
          repoId,
          who,
        );
      for (const place of w.places ?? [])
        sql.exec(
          "INSERT INTO sources (account_id, source_id, role) VALUES (?, ?, NULL)",
          MAKER,
          place,
        );
      for (const [repoId, who] of w.withdrawn ?? [])
        sql.exec(
          "INSERT INTO withdrawals (repo_id, path, at, role, excepts) VALUES (?, ?, 2, NULL, 1)",
          repoId,
          pathOf(who),
        );
      if (w.logged === true) for (const { made } of triggers) sql.exec(made);
    },
  );
  return { id, stub, path: pathOf(NEW) };
}

/** At the agent's home, its copy run. Only that: a withdrawal's cascade stays to come. */
async function copied(
  instance: TenantDomain,
  state: DurableObjectState,
  names: World["names"],
): Promise<void> {
  const { sql } = state.storage;
  const message: MadeCopyMessage = {
    type: "reach/made-copy",
    agentId: NEW,
    role: "admin",
    repos: names,
    tenantId: null,
    after: 0,
    waits: 0,
  };
  sql.exec("DELETE FROM actor_queue");
  QueueSql.enqueue(sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: 0,
  });
  for (let i = 0; i < 20; i++) {
    sql.exec("UPDATE actor_queue SET scheduled = 0");
    await instance.alarm();
  }
}

/** The new agent given what its maker holds: what it has on each repository then. */
async function given(
  w: World,
  owner: "home" | "elsewhere" = "home",
): Promise<Record<number, string | null>> {
  const { stub, path } = await world(w, owner);
  if (owner === "elsewhere")
    for (let after: number | null = 0, i = 0; after !== null; i++) {
      expect(i).toBeLessThan(20);
      const answer = await stub.fetch(
        "https://tenant/reach/agents/" + String(NEW) + "/like",
        {
          method: "POST",
          headers: await service("made-copy", "repo"),
          body: JSON.stringify({
            makerId: MAKER,
            path,
            repos: w.names === "all" ? null : w.names,
            cap: 5,
            after,
          }),
        },
      );
      expect(answer.status).toBe(200);
      ({ next: after } = await answer.json<{ next: number | null }>());
    }
  return runInDurableObject(
    stub,
    async (instance: TenantDomain, state: DurableObjectState) => {
      const { sql } = state.storage;
      if (owner === "home") {
        await copied(instance, state, w.names);
      }
      if (w.logged === true)
        expect(
          AuditSql.selectAfter(sql, 0, 10).map(({ entry: e }) => [
            e.what,
            e.on.id,
            e.who?.id,
            e.by?.id,
            e.from?.why,
          ]),
        ).toEqual(
          w.repos.map((repoId) => [
            "role",
            repoId,
            NEW,
            MAKER,
            "made-by-agent",
          ]),
        );
      return Object.fromEntries(
        w.repos.map((repoId) => {
          const rank = ReachSql.rankOn(sql, repoId, NEW, {
            public: false,
            direct: true,
          });
          const row = ReachSql.selectAccess(sql, repoId, NEW);
          const role = ReachSql.roleAt(rank);
          return [repoId, row?.refs == null ? role : role + " " + row.refs];
        }),
      );
    },
  );
}

describe.each(["home", "elsewhere"] as const)(
  "an agent made by another, %s",
  (owner) => {
    it("is held to the branches its maker, and the agent above that, are held to", async () => {
      const limited = (who: number): Promise<unknown> =>
        given(
          {
            repos: [501],
            names: "all",
            rows: [
              {
                on: 501,
                who: TOP,
                role: "write",
                ...(who === TOP && { refs: DOCS }),
              },
              {
                on: 501,
                who: MAKER,
                role: "write",
                ...(who === MAKER && { refs: DOCS }),
              },
            ],
          },
          owner,
        );
      expect(await limited(MAKER)).toEqual({ 501: "write " + DOCS });
      expect(await limited(TOP)).toEqual({ 501: "write " + DOCS });
    });

    it("has what it's given in the audit log as its maker's doing", async () => {
      const w: World = {
        repos: [501, 502],
        names: [501, 502],
        rows: [
          { on: 501, who: MAKER, role: "write" },
          { on: 502, who: MAKER, role: "read" },
        ],
        logged: true,
      };
      expect(await given(w, owner)).toEqual({ 501: "write", 502: "read" });
    });

    it("reads where the limits above it differ, since no one list says both", async () => {
      expect(
        await given(
          {
            repos: [501],
            names: "all",
            rows: [
              { on: 501, who: TOP, role: "admin", refs: '["refs/heads/main"]' },
              { on: 501, who: MAKER, role: "write", refs: DOCS },
            ],
          },
          owner,
        ),
      ).toEqual({ 501: "read" });
    });

    it("is given each repository its grant names, where its maker holds all of them or a row on it", async () => {
      expect(
        await given(
          {
            repos: [501, 502, 503, 504],
            names: [501, 502, 503],
            all: { [MAKER]: "write" },
            rows: [{ on: 502, who: MAKER, role: "read" }],
            out: [[503, MAKER]],
          },
          owner,
        ),
      ).toEqual({ 501: "write", 502: "read", 503: null, 504: null });
    });

    it("is given all of them with its maker's exceptions and limits, more than a page of them", async () => {
      const many = Array.from({ length: 60 }, (_, i) => 501 + i);
      const kept = await given(
        {
          repos: [...many, 600, 601, 602],
          names: "all",
          all: { [MAKER]: "write" },
          out: many.map((repoId) => [repoId, MAKER]),
          rows: [
            { on: 600, who: MAKER, role: "write", refs: DOCS },
            { on: 601, who: TOP, role: "write", refs: DOCS },
          ],
        },
        owner,
      );
      expect(many.filter((repoId) => kept[repoId] !== null)).toEqual([]);
      expect([kept[600], kept[601], kept[602]]).toEqual([
        "write " + DOCS,
        "write " + DOCS,
        "write",
      ]);
    });

    it("isn't given what's being withdrawn from an agent above it", async () => {
      for (const names of ["all", [501, 502]] as const)
        expect(
          await given(
            {
              repos: [501, 502],
              names,
              all: { [MAKER]: "write" },
              withdrawn: [[501, TOP]],
            },
            owner,
          ),
          JSON.stringify(names),
        ).toEqual({ 501: null, 502: "write" });
    });

    it("stays out of a repository it was kept out of", async () => {
      for (const names of ["all", [501]] as const)
        expect(
          await given(
            {
              repos: [501],
              names,
              all: { [MAKER]: "admin" },
              rows: [{ on: 501, who: MAKER, role: "admin" }],
              out: [[501, NEW]],
            },
            owner,
          ),
          JSON.stringify(names),
        ).toEqual({ 501: null });
    });
  },
);

it("is given all of another owner's repositories, where that's all its maker has there", async () => {
  const there = await world(
    { repos: [501, 502], names: "all", all: { [MAKER]: "write" } },
    "elsewhere",
  );
  const home = await world(
    { repos: [], names: "all", places: [there.id] },
    "home",
  );
  await runInDurableObject(
    home.stub,
    (instance: TenantDomain, state: DurableObjectState) =>
      copied(instance, state, "all"),
  );
  const ranks = await runInDurableObject(
    there.stub,
    (_: TenantDomain, state: DurableObjectState) =>
      [501, 502].map((repoId) =>
        ReachSql.roleAt(
          ReachSql.rankOn(state.storage.sql, repoId, NEW, {
            public: false,
            direct: true,
          }),
        ),
      ),
  );
  expect(ranks).toEqual(["write", "write"]);
});

/** `by` takes the new agent, `home`'s, out of repository 501. */
async function takenOut(
  stub: Awaited<ReturnType<typeof tenant>>,
  by: number,
  home: number,
): Promise<number> {
  await applyDirectory(env.directory);
  await env.directory.batch([
    env.directory
      .prepare(
        "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc, maker_id) VALUES (?1, ?2, 'fresh', 'fresh', ?2)",
      )
      .bind(NEW, home),
  ]);
  const seal = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      kind: "user",
      id: by,
      login: "p" + String(by),
      owner: null,
      chain: [],
      token: null,
      session: null,
      credential: { kind: "signed-in" },
      grantVersion: null,
    },
  });
  const res = await stub.fetch(
    "https://tenant/reach/access/501/" + String(NEW),
    { method: "DELETE", headers: { Authorization: "Bearer " + seal } },
  );
  await res.text();
  return res.status;
}

it("stays out of a repository it was taken out of before its maker's roles reached it", async () => {
  const w = {
    repos: [501, 502],
    names: "all",
    all: { [MAKER]: "write" },
  } as const;
  const { id, stub } = await world(w, "home");
  expect(await takenOut(stub, id, id)).toBeLessThan(300);
  await runInDurableObject(
    stub,
    async (instance: TenantDomain, state: DurableObjectState) => {
      await copied(instance, state, w.names);
      const role = (repoId: number) =>
        ReachSql.roleAt(
          ReachSql.rankOn(state.storage.sql, repoId, NEW, {
            public: false,
            direct: true,
          }),
        );
      expect([role(501), role(502)]).toEqual([null, "write"]);
    },
  );
});

it("leaves nothing behind when somebody with no role there takes out their own agent, which had none", async () => {
  const { stub } = await world({ repos: [501], names: "all" }, "elsewhere");
  // It's theirs, and "done" would say that the repository is here.
  expect(await takenOut(stub, PERSON, PERSON)).toBe(404);
  await runInDurableObject(
    stub,
    (_: TenantDomain, state: DurableObjectState) => {
      expect(
        state.storage.sql.exec("SELECT * FROM shut_out").toArray(),
      ).toEqual([]);
    },
  );
});

it("an organization's agent a person made has what they named in the audit log as that person's doing", async () => {
  const id = ++tenants;
  const stub = await tenant(id, "Organization");
  await runInDurableObject(
    stub,
    async (instance: TenantDomain, state: DurableObjectState) => {
      const { sql } = state.storage;
      sql.exec(
        "INSERT INTO repos (repo_id, name, owner_id, visibility) VALUES (501, 'r501', ?, 'private')",
        id,
      );
      sql.exec(
        "INSERT INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES (?, 'new', 'Bot', '', ?, ?)",
        NEW,
        id,
        JSON.stringify([PERSON]),
      );
      sql.exec(
        "INSERT INTO agent_standing (account_id, version, state) VALUES (?, 1, 'live')",
        NEW,
      );
      await copied(instance, state, [501]);
      expect(
        AuditSql.selectAfter(sql, 0, 10)
          .filter(({ entry: e }) => e.from?.why === "granted")
          .map(({ entry: e }) => [e.what, e.on.id, e.who?.id, e.by?.id]),
      ).toEqual([["role", 501, NEW, PERSON]]);
    },
  );
});
