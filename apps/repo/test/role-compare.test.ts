// The comparison of today's role rule with the one that replaces it (role-compare-ops.ts), on Tenants
// made up at random: it finds the agents the conversion gives nothing or less, names nothing that isn't
// everyone's to see, and leaves the Tenant as it was.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import { AGENT_IDS, LEGACY_AGENT_IDS } from "@githost/directory/read";
import { describe, expect, it } from "vitest";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import * as RoleCompareOps from "../src/tenant/reach/role-compare-ops.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const ROLES = ["read", "triage", "write", "maintain", "admin"] as const;
const PEOPLE = [11, 12, 13];
const REPOS = [501, 502, 503, 504, 505];
/** Agents made before ids were kept under 2^31, and since. */
const AGENTS = [1, 2, 3, 4, 5, 6, 7].map(
  (n) => (n % 2 === 0 ? LEGACY_AGENT_IDS : AGENT_IDS) + n,
);

/** Numbers from a seed, the same each run. */
function random(seed: number) {
  let s = seed;
  const next = (): number => {
    s = (Math.imul(s ^ (s >>> 15), 2246822519) + 0x6d2b79f5) | 0;
    return ((s ^ (s >>> 13)) >>> 0) / 4294967296;
  };
  const chance = (p: number): boolean => next() < p;
  const pick = <T>(from: readonly T[]): T => {
    const x = from[Math.floor(next() * from.length)];
    if (x === undefined) throw new Error("nothing to pick from");
    return x;
  };
  return { chance, pick };
}

const service = async (purpose: string) => ({
  Authorization:
    "Bearer " +
    (await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { kind: "service", purpose, anonymous: true },
    })),
  "Content-Type": "application/json",
});

/** A Tenant of `kind`, its tables empty, with nothing firing as they're filled. */
async function tenant(id: number, kind: "User" | "Organization") {
  const stub = env.TenantDomain.getByName("t" + String(id));
  const made = await stub.fetch("https://tenant/", {
    method: "POST",
    headers: await service("construct"),
    body: JSON.stringify({
      tenantId: id,
      kind,
      firstOwner: kind === "Organization" ? PEOPLE[0] : null,
    }),
  });
  expect(made.status, await made.text()).toBe(201);
  return stub;
}

const TABLES = [
  "accounts",
  "repos",
  "members",
  "base",
  "teams",
  "team_members",
  "team_grants",
  "access",
  "shut_out",
  "agent_grants",
  "made_agents",
  "agent_made_repos",
] as const;

function fill(
  sql: SqlStorage,
  id: number,
  kind: "User" | "Organization",
  seed: number,
): void {
  const { chance, pick } = random(seed);
  const run = (query: string, ...binds: (string | number | null)[]): void => {
    sql.exec(query, ...binds);
  };
  for (const { name } of sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN (SELECT value FROM json_each(?))",
      JSON.stringify(TABLES),
    )
    .toArray())
    run("DROP TRIGGER " + name);
  for (const table of TABLES) run("DELETE FROM " + table);
  const account = (
    who: number,
    type: string,
    owner: number | null,
    chain: string | null,
  ): void => {
    run(
      "INSERT INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES (?, ?, ?, '', ?, ?)",
      who,
      "a" + String(who),
      type,
      owner,
      chain,
    );
  };
  account(id, kind, null, null);
  for (const p of PEOPLE) if (p !== id) account(p, "User", null, null);
  run(
    "INSERT INTO base (id, role) VALUES (1, ?)",
    chance(0.3) ? null : pick(ROLES),
  );
  for (const team of [1, 2]) {
    run(
      "INSERT INTO teams (team_id, slug, name) VALUES (?, ?, ?)",
      team,
      "t" + String(team),
      "T",
    );
  }
  const chains = new Map<number, number[]>();
  AGENTS.forEach((agent, i) => {
    const maker = chance(0.6) && i > 0 ? pick(AGENTS.slice(0, i)) : undefined;
    const chain =
      maker === undefined
        ? [pick(PEOPLE)]
        : [maker, ...(chains.get(maker) ?? [])];
    chains.set(agent, chain);
    const here = chance(0.75);
    const owner = here ? id : pick(PEOPLE);
    const repos = chance(0.5)
      ? "all"
      : REPOS.filter(() => chance(0.5)).concat(999);
    const limits = JSON.stringify({
      scopes: pick([
        { contents: "read" },
        { contents: "write" },
        { administration: "write", contents: "write" },
      ]),
      repos,
      refs: null,
      paths: null,
      expiresAt: null,
      makesRepos: false,
    });
    const known = chance(0.9);
    if (known)
      account(agent, "Bot", owner, chance(0.05) ? null : JSON.stringify(chain));
    if (here && chance(0.9))
      run(
        "INSERT INTO agent_grants (account_id, version, limits) VALUES (?, 1, ?)",
        agent,
        chance(0.2) ? null : chance(0.1) ? '"unreadable"' : limits,
      );
    if (!here || chance(0.1))
      run(
        "INSERT INTO made_agents (account_id, anchor_id, chain, repos, seen_at) VALUES (?, ?, ?, ?, ?)",
        agent,
        chain[0] ?? agent,
        JSON.stringify(chain),
        repos === "all" ? null : JSON.stringify(repos),
        chance(0.7) ? 5 : null,
      );
  });
  for (const repo of REPOS)
    run(
      "INSERT INTO repos (repo_id, name, owner_id, visibility) VALUES (?, ?, ?, ?)",
      repo,
      "r" + String(repo),
      id,
      pick(["public", "private"]),
    );
  for (const who of [...PEOPLE, ...AGENTS]) {
    const agent = who >= AGENT_IDS;
    if (kind === "Organization" && chance(agent ? 0.15 : 0.7))
      run(
        "INSERT INTO members (account_id, role) VALUES (?, ?)",
        who,
        !agent && chance(0.4) ? "owner" : "member",
      );
    for (const team of [1, 2])
      if (kind === "Organization" && chance(agent ? 0.15 : 0.4))
        run(
          "INSERT INTO team_members (team_id, account_id) VALUES (?, ?)",
          team,
          who,
        );
    for (const repo of REPOS) {
      const given = chance(agent ? 0.35 : 0.5);
      if (given)
        run(
          "INSERT INTO access (repo_id, account_id, role, refs, paths, giver_root) VALUES (?, ?, ?, ?, ?, ?)",
          repo,
          who,
          pick(ROLES),
          chance(0.3) ? pick(['["docs/*"]', '["main"]']) : null,
          chance(0.1) ? '["docs/"]' : null,
          agent && chance(0.5) ? pick(AGENTS) : null,
        );
      else if (agent && chance(0.15))
        run(
          "INSERT INTO shut_out (repo_id, account_id) VALUES (?, ?)",
          repo,
          who,
        );
      if (agent && chance(0.07))
        run(
          "INSERT INTO agent_made_repos (agent_id, repo_id) VALUES (?, ?)",
          who,
          repo,
        );
    }
  }
  for (const team of [1, 2])
    for (const repo of REPOS)
      if (chance(0.4))
        run(
          "INSERT INTO team_grants (repo_id, team_id, role) VALUES (?, ?, ?)",
          repo,
          team,
          pick(ROLES),
        );
}

/** Every row of every table here, as text: what a comparison mustn't change. */
function everything(sql: SqlStorage): string {
  return JSON.stringify(
    sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite%' ORDER BY name",
      )
      .toArray()
      .map(({ name }) => [
        name,
        sql.exec('SELECT * FROM "' + name + '"').toArray(),
      ]),
  );
}

type Counts = Omit<Reach.RoleComparison, "next" | "agents">;

/** Every page of the comparison, added up, and the most rows one read and wrote. */
function compared(
  state: DurableObjectState,
  id: number,
  kind: "User" | "Organization",
): { counts: Counts; agents: Reach.ComparedAgent[] } {
  const { sql } = state.storage;
  const counts = {
    pairs: 0,
    roles: 0,
    gains: 0,
    reviews: 0,
    limits: 0,
    bothLimited: 0,
    limitsDiffer: 0,
    fromTeams: 0,
    fromBase: 0,
  };
  const agents: Reach.ComparedAgent[] = [];
  let from: Reach.ComparedTo | null = { agentId: 0, repoId: 0 };
  while (from !== null) {
    const page: Reach.RoleComparison = RoleCompareOps.comparePage(
      {
        sql,
        storage: state.storage,
        entity: { tenantId: id, kind, createdAt: 0, epoch: 1 },
      },
      from,
    );
    for (const k of Object.keys(counts) as (keyof typeof counts)[])
      counts[k] += page[k];
    agents.push(...page.agents);
    from = page.next;
  }
  return { counts, agents };
}

const rankOf = (role: Reach.Role | null): number =>
  role === null ? 0 : 1 + ROLES.indexOf(role);

describe("comparing today's roles with the ones agents' own rows would give", () => {
  it("lists who'd have less and why, finds nobody with more, and changes nothing", async () => {
    const found = {
      pairs: 0,
      chain: 0,
      maker: 0,
      grant: 0,
      less: 0,
      teams: 0,
      base: 0,
      differ: 0,
    };
    for (let seed = 1; seed <= 40; seed++) {
      const id = 700 + seed;
      const stub = await tenant(id, "Organization");
      await runInDurableObject(
        stub,
        (_: TenantDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          fill(sql, id, "Organization", seed);
          const was = everything(sql);
          const { counts, agents } = compared(state, id, "Organization");
          expect(everything(sql)).toBe(was);
          found.pairs += counts.pairs;
          found.teams += counts.fromTeams;
          found.base += counts.fromBase;
          found.differ += counts.limitsDiffer;
          expect(counts, "seed " + String(seed)).toMatchObject({
            reviews: 0,
            gains: 0,
            limits: 0,
          });
          const closed = new Set(
            sql
              .exec<{ repoId: number }>(
                "SELECT repo_id AS repoId FROM repos WHERE visibility = 'private'",
              )
              .toArray()
              .map((r) => r.repoId),
          );
          let less = 0;
          for (const agent of agents) {
            const at = JSON.stringify({ seed, agent });
            if (agent.nothing !== null) found[agent.nothing]++;
            if (agent.makerNothing) {
              found.maker++;
              expect(agent.nothing, at).toBe(null);
            }
            if (agent.nothing !== null) expect(agent.all, at).toBe(null);
            expect(agent.login, at).toBe(null);
            for (const r of agent.repos) {
              expect(rankOf(r.is), at).toBeLessThanOrEqual(rankOf(r.was));
              expect(r.repo === null, at).toBe(closed.has(r.repoId));
              if (r.is === r.was) continue;
              less++;
              // Only for a reason it says.
              expect(agent.nothing !== null || r.limits === "differ", at).toBe(
                true,
              );
            }
          }
          expect(less).toBe(counts.roles);
          found.less += less;
        },
      );
    }
    expect(found.pairs).toBe(40 * AGENTS.length * REPOS.length);
    for (const [what, n] of Object.entries(found))
      expect(n, what).toBeGreaterThan(0);
  }, 300_000);

  const [OURS = 0, THEIRS = 0] = AGENTS;

  it("finds a gain and a lost limit where a conversion has them", async () => {
    const stub = await tenant(692, "Organization");
    await runInDurableObject(
      stub,
      (_: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        fill(sql, 692, "Organization", 7);
        sql.exec("DELETE FROM access");
        sql.exec("DELETE FROM base");
        sql.exec("DELETE FROM members WHERE account_id >= ?", AGENT_IDS);
        sql.exec("DELETE FROM team_members");
        sql.exec("DELETE FROM shut_out");
        sql.exec("DELETE FROM made_agents");
        sql.exec("DELETE FROM agent_made_repos");
        sql.exec("DELETE FROM agent_grants");
        sql.exec(
          "UPDATE accounts SET chain = '[11]', owner_id = 11 WHERE kind = 'Bot'",
        );
        for (const [repoId, who, role] of [
          [501, 11, "admin"],
          [502, 11, "admin"],
          [501, OURS, "write"],
          [502, OURS, "read"],
        ] as const)
          sql.exec(
            "INSERT INTO access (repo_id, account_id, role, refs) VALUES (?, ?, ?, ?)",
            repoId,
            who,
            role,
            who === OURS ? '["main"]' : null,
          );
        sql.exec(
          "INSERT OR REPLACE INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES (?, 'x', 'Bot', '', 11, '[11]')",
          OURS,
        );
        // A trigger stands in for a fault in the conversion itself.
        sql.exec(
          "CREATE TRIGGER wrong AFTER UPDATE ON access WHEN new.account_id = " +
            String(OURS) +
            " AND new.refs IS NOT NULL BEGIN UPDATE access SET role = 'admin', refs = NULL " +
            "WHERE repo_id = new.repo_id AND account_id = new.account_id; END",
        );
        const { counts, agents } = compared(state, 692, "Organization");
        expect(counts).toMatchObject({ gains: 2, limits: 2 });
        expect(agents.find((a) => a.id === OURS)?.repos).toMatchObject([
          { repoId: 501, was: "write", is: "admin", limits: "lost" },
          { repoId: 502, was: "read", is: "admin", limits: "lost" },
        ]);
      },
    );
  });

  it("names agents and private repositories in githost's own organization alone", async () => {
    const stub = await tenant(690, "Organization");
    await runInDurableObject(
      stub,
      (_: TenantDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        fill(sql, 690, "Organization", 7);
        sql.exec("UPDATE repos SET visibility = 'private'");
        // Two nobody here knows the makers of, so both are listed: one the organization's own.
        for (const [who, owner] of [
          [OURS, 690],
          [THEIRS, 11],
        ] as const) {
          sql.exec("DELETE FROM made_agents WHERE account_id = ?", who);
          sql.exec(
            "INSERT OR REPLACE INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES (?, ?, 'Bot', '', ?, NULL)",
            who,
            "a" + String(who),
            owner,
          );
        }
        const says = (): Reach.ComparedAgent[] =>
          compared(state, 690, "Organization").agents;
        const elsewhere = says();
        expect(elsewhere.flatMap((a) => a.repos).length).toBeGreaterThan(0);
        expect(JSON.stringify(elsewhere)).not.toMatch(/"(?:login|repo)":"/);
        sql.exec(
          "UPDATE accounts SET login = 'githost' WHERE account_id = 690",
        );
        const ours = says();
        const login = (who: number): string | null | undefined =>
          ours.find((a) => a.id === who)?.login;
        expect(login(OURS)).toBe("a" + String(OURS));
        // Another owner's agent's login says whose it is.
        expect(login(THEIRS)).toBe(null);
        expect(
          ours
            .flatMap((a) => a.repos)
            .every((r) => r.repo === "r" + String(r.repoId)),
        ).toBe(true);
      },
    );
  });

  it("answers auth's own purpose, and refuses anyone else", async () => {
    const stub = await tenant(691, "Organization");
    await runInDurableObject(
      stub,
      (_: TenantDomain, state: DurableObjectState) => {
        fill(state.storage.sql, 691, "Organization", 7);
      },
    );
    const ask = async (purpose: string, query = "") =>
      stub.fetch("https://tenant/reach/compare" + query, {
        headers: await service(purpose),
      });
    const answered = await ask("role-compare");
    expect(answered.status).toBe(200);
    expect(await answered.json()).toMatchObject({
      pairs: AGENTS.length * REPOS.length,
      next: null,
    });
    const rest = await ask(
      "role-compare",
      "?agentId=" + String(Math.max(...AGENTS)) + "&repoId=0",
    );
    expect(await rest.json()).toMatchObject({ pairs: REPOS.length });
    const refused = await ask("members");
    expect(refused.status).toBe(401);
    await refused.text();
    const odd = await ask("role-compare", "?agentId=x");
    expect(odd.status).toBe(400);
    await odd.text();
  });
});
