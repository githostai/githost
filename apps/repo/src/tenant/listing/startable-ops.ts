// POST /agents/startable (docs/contributing/mods.md, "Starting and waking agents"): whether a mod's
// start of these agents would be refused now, from what their home keeps already (each listing row's
// stop and budget, the chain, the members, the lander's grant), so one call answers for all of them.
// auth asks it all again at the agent when a hook starts it (session-ops.ts modStart) and has the last
// word: this can be a few seconds behind it. Local SQL only.
import type { SqlStorage } from "@cloudflare/workers-types";
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import type * as Tenant from "../tenant.ts";
import * as Listing from "./listing.ts";
import * as ListingSql from "./listing-sql.ts";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

const isWho = (v: unknown): v is Listing.StartableWho =>
  isRecord(v) &&
  isId(v["id"]) &&
  (v["kind"] === "user" || v["kind"] === "agent");

/** The body, or 422. */
function bodyOf(v: unknown): Listing.StartableBody {
  if (isRecord(v)) {
    const { lander, reader, agents } = v;
    if (
      isWho(lander) &&
      (reader === null || isWho(reader)) &&
      Array.isArray(agents) &&
      agents.length <= Listing.MAX_STARTABLE &&
      agents.every(isId)
    )
      return { lander, reader, agents };
  }
  throw new HttpError({
    status: 422,
    type: "invalid",
    message: `lander, reader (or null) and at most ${String(Listing.MAX_STARTABLE)} agents`,
  });
}

/**
 * Whether `who` could start an agent with this chain by hand, as auth's StopOps.standingsOf judges a
 * mod's lander: an agent in its chain; its person owner; for an organization's, an owner of it, or a
 * member in its chain. A site administrator counts for nothing here, as there.
 */
function standsOver(
  access: Tenant.ContextAccess,
): (who: Listing.StartableWho, chain: readonly number[]) => boolean {
  const { sql, entity } = access.context;
  const roles = new Map<number, string | undefined>();
  const roleOf = (id: number): string | undefined => {
    if (!roles.has(id)) roles.set(id, ReachSql.selectMember(sql, id)?.role);
    return roles.get(id);
  };
  return (who, chain) => {
    if (who.kind === "agent") return chain.includes(who.id);
    if (entity.kind === "User") return who.id === entity.tenantId;
    const role = roleOf(who.id);
    return role === "owner" || (role !== undefined && chain.includes(who.id));
  };
}

/** Whether an agent's grant lets it start agents, as auth's requireAgentsWrite: no grant limits nothing. */
function grantStarts(sql: SqlStorage, agentId: number, now: number): boolean {
  const text = ReachSql.selectGrant(sql, agentId)?.limits ?? null;
  if (text === null) return true;
  const limits: unknown = JSON.parse(text);
  if (!isRecord(limits)) return false;
  const { scopes, expiresAt } = limits;
  return (
    (typeof expiresAt !== "number" || expiresAt > now) &&
    isRecord(scopes) &&
    scopes["agents"] === "write"
  );
}

/** How a start of each agent would go, for its reader. */
function startable(
  access: Tenant.ContextAccess,
  { lander, reader, agents }: Listing.StartableBody,
  now: number,
): Listing.StartableAnswer {
  const { sql } = access.context;
  if (reader === null) return { states: agents.map(() => "unseen") };
  const over = standsOver(access);
  const rows = new Map<number, Listing.Row | undefined>();
  const rowOf = (id: number): Listing.Row | undefined => {
    if (!rows.has(id)) rows.set(id, ListingSql.select(sql, id));
    return rows.get(id);
  };
  let landerStarts: boolean | undefined;
  const stateOf = (id: number): Listing.StartableState => {
    // Not an agent this home keeps: the same answer as one the reader can't start.
    if (!isAgentId(id) || DirectorySql.selectAccount(sql, id) === undefined)
      return "unseen";
    const chain = DirectorySql.selectChain(sql, id) ?? [];
    if (!over(reader, chain)) return "unseen";
    if (!over(lander, chain)) return "lander";
    // A lander's grant is told only to the lander: an agent between them in the chain couldn't read
    // it otherwise. auth refuses such a start anyway, when a hook asks.
    if (lander.kind === "agent" && reader.id === lander.id) {
      landerStarts ??= grantStarts(sql, lander.id, now);
      if (!landerStarts) return "lander";
    }
    const row = rowOf(id);
    if (row === undefined || row.revokedAt !== null) return "retired";
    if (row.stop !== null) return "stopped";
    // Its own budget, else the nearest above it that has one: what it spends from.
    for (const at of [id, ...chain.filter(isAgentId)]) {
      const held = rowOf(at);
      // One above whose row isn't here yet: what it holds isn't known, so nothing is said.
      if (held === undefined) return "could";
      if (held.spend !== null && held.spend.budget !== null)
        return held.spend.exhaustedAt === null ? "could" : "spent";
    }
    return "unbudgeted";
  };
  return { states: agents.map(stateOf) };
}

export { bodyOf, startable };
