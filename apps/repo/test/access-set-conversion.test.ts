// access-set 0001 on Tenants made up at random, against the rule agents' roles came from before it
// (access-set/old-rule.ts): nobody has more on any repository than that rule gave, on one made
// tomorrow too, and each has as much wherever the Tenant knew what it was. The branch and path limits
// above an agent are on its own row after, so they hold it once its maker retires.
import { runInDurableObject } from "cloudflare:test";
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import { isAgentId } from "@githost/directory/read";
import { describe, expect, it } from "vitest";
import CONVERSION from "../migrations/access-set/0001-access-set.sql";
import * as ReachSql from "../src/tenant/reach/reach-sql.ts";
import { storedGrant } from "../src/tenant/reach/reach-grant.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { AGENTS, fill, REPOS, tenant } from "./access-set/made-up.ts";
import * as OldRule from "./access-set/old-rule.ts";

const OWN = { public: false, direct: true } as const;
/** A repository made after the conversion: only "all of" reaches it. */
const TOMORROW = 599;
const WRITE = ReachSql.rankOf("write");

/** The Tenant as it was before access-set 0001: its columns and tables gone. */
function undone(sql: SqlStorage): void {
  for (const statement of [
    "DROP INDEX access_below",
    "ALTER TABLE access DROP COLUMN creator_path",
    "ALTER TABLE access DROP COLUMN given_at",
    "DROP TABLE agent_all",
    "DROP TABLE withdrawals",
  ])
    sql.exec(statement);
}

/** Whether what `agent` had is known here: who made it, and at its home its grant (null: none yet). */
function knownHere(sql: SqlStorage, agent: number, home: number): boolean {
  const chain = sql
    .exec<{ readonly chain: string | null }>(
      "SELECT COALESCE((SELECT chain FROM made_agents WHERE account_id = ?1), " +
        "(SELECT chain FROM accounts WHERE account_id = ?1)) AS chain",
      agent,
    )
    .one().chain;
  if (chain === null || chain === "[]") return false;
  const at = sql
    .exec<{ readonly ownerId: number | null }>(
      "SELECT owner_id AS ownerId FROM accounts WHERE account_id = ?",
      agent,
    )
    .toArray()[0];
  if (at?.ownerId !== home) return true;
  const grant = ReachSql.selectGrant(sql, agent);
  return grant !== undefined && storedGrant(grant.limits) !== undefined;
}

/** The repositories its grant names as far as is known here; null for every one. */
function named(sql: SqlStorage, agent: number): readonly number[] | null {
  const seen = sql
    .exec<{ readonly repos: string | null }>(
      "SELECT repos FROM made_agents WHERE account_id = ? AND seen_at IS NOT NULL",
      agent,
    )
    .toArray()[0];
  if (seen !== undefined)
    return seen.repos === null ? null : (JSON.parse(seen.repos) as number[]);
  const grant = storedGrant(ReachSql.selectGrant(sql, agent)?.limits ?? null);
  return grant === undefined || grant === null || grant.repos === "all"
    ? null
    : grant.repos;
}

/** What an agent had on a repository, worked out before. */
interface Had {
  readonly agent: number;
  readonly repoId: number;
  readonly chain: readonly number[];
  readonly known: boolean;
  readonly names: boolean;
  readonly rank: number;
  /** The same without the person above them, whom the conversion doesn't count: they cap each request. */
  readonly uncapped: number;
  /** The limits on it and the agents above it; the person above them is asked on each request. */
  readonly refs: readonly string[];
  readonly paths: readonly string[];
}

/** Each agent on each repository by the old rule, `TOMORROW`'s among them. */
function before(
  sql: SqlStorage,
  home: number,
  chains: ReadonlyMap<number, readonly number[]>,
): Had[] {
  return AGENTS.flatMap((agent) => {
    const chain = chains.get(agent) ?? [];
    const accounts = [agent, ...chain];
    const names = named(sql, agent);
    const known = knownHere(sql, agent, home);
    return [...REPOS, TOMORROW].map((repoId) => ({
      agent,
      repoId,
      chain,
      known,
      names: names === null || names.includes(repoId),
      rank: OldRule.chainRankOn(sql, repoId, accounts, OWN),
      uncapped: OldRule.chainRankOn(
        sql,
        repoId,
        accounts.filter(isAgentId),
        OWN,
      ),
      refs: OldRule.limitsOn(sql, repoId, accounts.filter(isAgentId), "refs"),
      paths: OldRule.limitsOn(sql, repoId, accounts.filter(isAgentId), "paths"),
    }));
  });
}

const tomorrow = (sql: SqlStorage, id: number): void => {
  sql.exec(
    "INSERT INTO repos (repo_id, name, owner_id, visibility) VALUES (?, 'tomorrow', ?, 'private')",
    TOMORROW,
    id,
  );
};

/** The Tenants made so far: a person's is made up again and again. */
const made = new Map<number, Awaited<ReturnType<typeof tenant>>>();

/** Runs `work` on a Tenant made up from `seed`, as it was before the conversion, and puts it back. */
async function madeUp(
  seed: number,
  work: (
    sql: SqlStorage,
    id: number,
    chains: ReadonlyMap<number, readonly number[]>,
  ) => void,
): Promise<void> {
  const kind = seed % 3 === 0 ? "User" : "Organization";
  // A person's Tenant is one of the people's.
  const id = kind === "User" ? 11 : 700 + seed;
  const stub = made.get(id) ?? (await tenant(id, kind));
  made.set(id, stub);
  await runInDurableObject(
    stub,
    (_: TenantDomain, state: DurableObjectState) => {
      let done = false as boolean;
      try {
        state.storage.transactionSync(() => {
          const { sql } = state.storage;
          undone(sql);
          work(sql, id, fill(sql, id, kind, seed));
          done = true;
          throw new Error("put back");
        });
      } catch (error) {
        if (!done) throw error;
      }
    },
  );
}

const SEEDS = Array.from({ length: 80 }, (_, i) => i + 1);

describe("what agents hold once each has rows of its own", () => {
  it("is what they had, never more, and nothing where that wasn't known", async () => {
    const seen = { pairs: 0, same: 0, unknown: 0, limited: 0, differ: 0 };
    for (const seed of SEEDS)
      await madeUp(seed, (sql, id, chains) => {
        tomorrow(sql, id);
        const had = before(sql, id, chains);
        sql.exec("DELETE FROM repos WHERE repo_id = ?", TOMORROW);
        sql.exec(CONVERSION);
        tomorrow(sql, id);
        for (const h of had) {
          const at = JSON.stringify({ seed, ...h });
          const rank = ReachSql.chainRankOn(
            sql,
            h.repoId,
            [h.agent, ...h.chain],
            OWN,
          );
          const row = ReachSql.selectAccess(sql, h.repoId, h.agent);
          seen.pairs++;
          expect(rank, at).toBeLessThanOrEqual(h.rank);
          if (!h.known) {
            seen.unknown++;
            expect(ReachSql.rankOn(sql, h.repoId, h.agent, OWN), at).toBe(0);
            continue;
          }
          const differ = h.refs.length > 1 || h.paths.length > 1;
          if (differ && h.uncapped >= WRITE) {
            seen.differ++;
            expect(rank, at).toBeLessThanOrEqual(1);
          } else if (h.names) {
            seen.same++;
            expect(rank, at).toBe(h.rank);
          }
          if (rank < WRITE) continue;
          // Its own row says each limit there was, whoever's it was.
          if (h.refs.length + h.paths.length > 0) seen.limited++;
          expect(row?.refs ?? null, at).toBe(h.refs[0] ?? null);
          expect(row?.paths ?? null, at).toBe(h.paths[0] ?? null);
        }
      });
    // Each kind came up, often enough to mean something.
    expect(seen.pairs).toBe(SEEDS.length * AGENTS.length * (REPOS.length + 1));
    expect(seen.same).toBeGreaterThan(500);
    expect(seen.unknown).toBeGreaterThan(100);
    expect(seen.limited).toBeGreaterThan(20);
    expect(seen.differ).toBeGreaterThan(5);
  }, 300_000);

  it("shows a conversion that loses a maker's limits, or guesses at makers it doesn't know", async () => {
    const wrong = (from: string, to: string): string => {
      expect(CONVERSION).toContain(from);
      return CONVERSION.replace(from, to);
    };
    const more = async (
      conversion: string,
      over: (sql: SqlStorage, h: Had) => boolean,
    ): Promise<number> => {
      let n = 0;
      for (const seed of SEEDS.slice(0, 30))
        await madeUp(seed, (sql, id, chains) => {
          const had = before(sql, id, chains);
          sql.exec(conversion);
          n += had.filter((h) => h.repoId !== TOMORROW && over(sql, h)).length;
        });
      return n;
    };
    const rankOf = (sql: SqlStorage, h: Had): number =>
      ReachSql.chainRankOn(sql, h.repoId, [h.agent, ...h.chain], OWN);
    expect(
      await more(
        wrong(
          "JOIN access_set_links l ON l.id = x.id\nJOIN access a",
          "JOIN access_set_links l ON l.id = x.id AND l.n = 0\nJOIN access a",
        ),
        (sql, h) =>
          rankOf(sql, h) >= WRITE &&
          h.refs.length > 0 &&
          ReachSql.selectAccess(sql, h.repoId, h.agent)?.refs == null,
      ),
    ).toBeGreaterThan(0);
    expect(
      await more(
        wrong(
          "UPDATE access_set_agents SET known = 1\nWHERE",
          "UPDATE access_set_agents SET known = 1\nWHERE 1 OR",
        ),
        (sql, h) => rankOf(sql, h) > h.rank,
      ),
    ).toBeGreaterThan(0);
  }, 300_000);
});
