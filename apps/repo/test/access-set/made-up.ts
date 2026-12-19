// Tenants made up at random, for what converts them (access-set-conversion.test.ts) and what's made
// in them after (access-set-made.test.ts).
import { env } from "cloudflare:workers";
import type { SqlStorage } from "@cloudflare/workers-types";
import { AGENT_IDS, LEGACY_AGENT_IDS } from "@githost/directory/read";
import { expect } from "vitest";
import { TEST_KEYS } from "../keys.ts";
import { testSeal } from "../seal.ts";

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

const service = async (purpose: string, iss: "auth" | "repo" = "auth") => ({
  Authorization:
    "Bearer " +
    (await testSeal({
      iss,
      key: iss === "auth" ? TEST_KEYS.authPrivate : TEST_KEYS.repoPrivate,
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

/**
 * A Tenant made up from `seed`, and each agent's chain as auth has it, which the Tenant may not know:
 * some have no chain here, some a grant that doesn't read, and some none.
 */
function fill(
  sql: SqlStorage,
  id: number,
  kind: "User" | "Organization",
  seed: number,
): ReadonlyMap<number, readonly number[]> {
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
      account(
        agent,
        "Bot",
        owner,
        chance(0.1) ? pick([null, "[]"]) : JSON.stringify(chain),
      );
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
  return chains;
}

export { AGENTS, PEOPLE, REPOS, ROLES, TABLES, fill, service, tenant };
