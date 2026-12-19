// `GET /reach/compare` (auth `role-compare`): a page of every agent here against every repository here,
// its role by today's rule beside the one its own rows would give, and the agents whose access someone
// should look at before the new rule decides. The rows are the conversion's own (role-compare-access-set.sql),
// run in a transaction that's put back, so this changes nothing and can't say other than it does. A
// private repository, and an agent outside githost's own organization, is an id and never a name.
import { isAgentId } from "@githost/directory/read";
import type * as Tenant from "../tenant.ts";
import { storedGrant } from "./reach-grant.ts";
import type * as Reach from "./reach.ts";
import * as RoleCompareSql from "./role-compare-sql.ts";
import * as ReachSql from "./reach-sql.ts";

/** Pairs of an agent and a repository one page compares, but for one agent's, compared whole. */
const PAIRS = 500;
/** Agents one page looks at, when there are few repositories or none. */
const AGENTS = 50;
/** Repositories one agent's entry lists, besides any that would be a fault; the rest are counted (`more`). */
const LISTED = 20;

const OWN = { public: false, direct: true } as const;
const WRITE = ReachSql.rankOf("write");

/** What an agent has on one repository by today's rule. */
interface Had {
  readonly repo: RoleCompareSql.RepoHere;
  readonly rank: number;
  readonly itself: boolean;
  /** Its branch limits and those of the agents above it, each once; then the path limits. */
  readonly refs: readonly string[];
  readonly paths: readonly string[];
  readonly through: readonly ("team" | "base")[];
}

/** An agent as today's rule has it, read before the conversion runs. */
interface Before {
  readonly agent: RoleCompareSql.Compared;
  readonly nothing: Reach.ComparedAgent["nothing"];
  readonly base: boolean;
  readonly had: readonly Had[];
  readonly person: number | undefined;
}

/** Why the conversion gives an agent nothing, where what it had isn't known here. */
function unknown(
  { sql, entity }: Pick<Tenant.Context, "sql" | "entity">,
  agent: RoleCompareSql.Compared,
): Reach.ComparedAgent["nothing"] {
  if (!agent.chain.some((id) => !isAgentId(id))) return "chain";
  if (RoleCompareSql.known(sql, agent.id)?.ownerId !== entity.tenantId)
    return null;
  const grant = ReachSql.selectGrant(sql, agent.id);
  return grant === undefined || storedGrant(grant.limits) === undefined
    ? "grant"
    : null;
}

/** The limits on the rows of `accounts` on a repository that hold their requests today, each once. */
function limitsOf(
  sql: Tenant.Context["sql"],
  repoId: number,
  accounts: readonly number[],
): Pick<Had, "refs" | "paths"> {
  const refs = new Set<string>();
  const paths = new Set<string>();
  for (const id of accounts) {
    const row = ReachSql.selectAccess(sql, repoId, id);
    if (row === undefined || (row.refs === null && row.paths === null))
      continue;
    const others = ReachSql.rankOn(sql, repoId, id, {
      public: true,
      direct: false,
    });
    if (others >= WRITE) continue;
    if (row.refs !== null) refs.add(row.refs);
    if (row.paths !== null) paths.add(row.paths);
  }
  return { refs: [...refs], paths: [...paths] };
}

function before(
  context: Pick<Tenant.Context, "sql" | "entity">,
  agent: RoleCompareSql.Compared,
  repos: readonly RoleCompareSql.RepoHere[],
): Before {
  const { sql } = context;
  const accounts = [agent.id, ...agent.chain];
  const agents = accounts.filter(isAgentId);
  const base = agents.some((id) => RoleCompareSql.hasBase(sql, id));
  const teams = agents.map((id) => RoleCompareSql.teamRepos(sql, id));
  return {
    agent,
    nothing: unknown(context, agent),
    base,
    person: agent.chain.find((id) => !isAgentId(id)),
    had: repos.map((repo) => ({
      repo,
      rank: ReachSql.chainRankOn(sql, repo.repoId, accounts, OWN),
      itself: ReachSql.countsItself(sql, repo.repoId, accounts, 0),
      ...limitsOf(sql, repo.repoId, agents),
      through: [
        ...(teams.some((t) => t.has(repo.repoId)) ? ["team" as const] : []),
        ...(base ? ["base" as const] : []),
      ],
    })),
  };
}

/** What every agent in `agents` would hold once converted; nothing stays changed. */
function tried(
  { sql, storage }: Pick<Tenant.Context, "sql" | "storage">,
  agents: readonly RoleCompareSql.Compared[],
): ReadonlyMap<number, RoleCompareSql.Converted> {
  const held = new Map<number, RoleCompareSql.Converted>();
  const putBack = new Error("put back");
  try {
    storage.transactionSync(() => {
      RoleCompareSql.convert(sql);
      for (const { id } of agents)
        held.set(id, RoleCompareSql.converted(sql, id));
      throw putBack;
    });
  } catch (error) {
    if (error !== putBack) throw error;
  }
  return held;
}

/** One page past `from`. */
function comparePage(
  context: Pick<Tenant.Context, "sql" | "storage" | "entity">,
  from: Reach.ComparedTo,
): Reach.RoleComparison {
  const { sql, entity } = context;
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
  const repos = RoleCompareSql.reposHere(sql);
  const most = Math.min(
    AGENTS,
    Math.max(1, Math.floor(PAIRS / Math.max(repos.length, 1))),
  );
  const agents: RoleCompareSql.Compared[] = [];
  for (let after = from.agentId - 1; agents.length < most;) {
    const agent = RoleCompareSql.nextAgent(sql, after);
    if (agent === undefined) break;
    agents.push(agent);
    after = agent.id;
  }
  if (agents.length === 0) return { ...counts, agents: [], next: null };
  const then = tried(context, agents);
  const ours =
    entity.kind === "Organization" &&
    RoleCompareSql.known(sql, entity.tenantId)?.login === "githost";
  const listed: Reach.ComparedAgent[] = [];
  for (const agent of agents) {
    const b = before(context, agent, repos);
    const held = then.get(agent.id);
    if (held === undefined) continue;
    const tree = [agent.id, ...agent.chain];
    const maker = agent.chain[0];
    const faults: Reach.ComparedRepo[] = [];
    const differing: Reach.ComparedRepo[] = [];
    for (const h of b.had) {
      const { repoId } = h.repo;
      counts.pairs++;
      const row = held.rows.get(repoId);
      const all = held.out.has(repoId) ? null : held.all;
      const mine = row ?? all;
      const owns = h.repo.ownerId === agent.id;
      const own = owns ? 5 : ReachSql.rankOf(mine?.role ?? null);
      // The new rule's agent is capped by the person at its chain's root; who that is, where it isn't
      // known here, its requests say.
      const now =
        b.person === undefined
          ? own
          : Math.min(own, ReachSql.rankOn(sql, repoId, b.person, OWN));
      // can() refuses it what its grant doesn't name, by either rule: no role there changes anything.
      if (agent.names !== null && !agent.names.includes(repoId)) continue;
      const differ = h.refs.length > 1 || h.paths.length > 1;
      const through = now > 0 ? h.through : [];
      if (now !== h.rank) counts.roles++;
      if (now > h.rank) counts.gains++;
      if (through.includes("team")) counts.fromTeams++;
      if (through.includes("base")) counts.fromBase++;
      if (h.rank >= WRITE && bothLimited(sql, repoId, agent)) {
        counts.bothLimited++;
        if (differ) counts.limitsDiffer++;
      }
      // Branch and path limits hold only who can write.
      const lost =
        now >= WRITE &&
        (differ ||
          (row?.refs ?? null) !== (h.refs[0] ?? null) ||
          (row?.paths ?? null) !== (h.paths[0] ?? null));
      if (lost) counts.limits++;
      if (now !== h.rank || lost || through.length > 0) {
        const entry: Reach.ComparedRepo = {
          repoId,
          repo: ours || h.repo.visibility === "public" ? h.repo.name : null,
          was: ReachSql.roleAt(h.rank),
          is: ReachSql.roleAt(now),
          ...(lost
            ? { limits: "lost" as const }
            : differ && { limits: "differ" as const }),
          through,
        };
        // What would be a fault first, so it's never among the ones only counted.
        if (now > h.rank || lost) faults.push(entry);
        else differing.push(entry);
      }
      // Where it has no role, whose review its would be decides nothing.
      if (h.rank === 0 || now === 0) continue;
      const giver = mine?.giverRoot ?? null;
      const itself = owns || giver === null || !tree.includes(giver);
      if (maker !== undefined && isAgentId(maker) && h.itself !== itself)
        counts.reviews++;
    }
    const makerNothing =
      b.nothing === null &&
      agent.chain.some((id) => {
        if (!isAgentId(id)) return false;
        const above = RoleCompareSql.nextAgent(sql, id - 1);
        return above?.id === id && unknown(context, above) !== null;
      });
    if (
      b.nothing === null &&
      !makerNothing &&
      held.all === null &&
      faults.length + differing.length === 0
    )
      continue;
    const who = RoleCompareSql.known(sql, agent.id);
    listed.push({
      id: agent.id,
      login: ours && who?.ownerId === entity.tenantId ? who.login : null,
      nothing: b.nothing,
      makerNothing,
      all: held.all?.role ?? null,
      allFromBase: held.all !== null && b.base,
      repos: [...faults, ...differing.slice(0, LISTED)],
      more: Math.max(differing.length - LISTED, 0),
    });
  }
  const last = agents.at(-1)?.id ?? 0;
  return {
    ...counts,
    agents: listed,
    next: agents.length < most ? null : { agentId: last + 1, repoId: 0 },
  };
}

/** Whether an agent and one above it both have branch or path limits on a repository. */
function bothLimited(
  sql: Tenant.Context["sql"],
  repoId: number,
  agent: RoleCompareSql.Compared,
): boolean {
  const limited = (id: number): boolean => {
    const { refs, paths } = limitsOf(sql, repoId, [id]);
    return refs.length + paths.length > 0;
  };
  return limited(agent.id) && agent.chain.filter(isAgentId).some(limited);
}

export { comparePage };
