// How a person's agents stand, worked out here for the agents this Tenant lists and told to that person's own
// Tenant (githost#157). Whose move it is gets judged as the person is told, from the rows as they are then, so
// a lead that stops needs one telling however many agents are under it, and nothing kept can drift.
import type { SqlStorage } from "@cloudflare/workers-types";
import { isAgentId } from "@githost/directory/read";
import { causeRow, isCause } from "@githost/lib/causes";
import type * as Tenant from "../tenant.ts";
import * as ViewsOps from "../views/views-ops.ts";
import * as NeedsSql from "./needs-sql.ts";
import * as Needs from "./needs.ts";

/** The person an agent answers to: the head of its chain; before its chain is known, a person's own Tenant's. */
const headOf = (
  entity: Tenant.Context["entity"],
  row: Pick<NeedsSql.Row, "headId">,
): number | null =>
  row.headId ?? (entity.kind === "User" ? entity.tenantId : null);

/**
 * The agent whose move it is while it can act: the one it asked, or the one that made it, which is the only one
 * told that it stopped. Null where only a person can put it right.
 */
function leadOf(row: NeedsSql.Row): number | null {
  if (row.needs === "asks")
    return row.needsWho !== null && isAgentId(row.needsWho)
      ? row.needsWho
      : null;
  if (row.needs !== "stuck" || row.creatorId === null) return null;
  if (!isAgentId(row.creatorId) || row.cause === null || !isCause(row.cause))
    return null;
  if (causeRow(row.cause).move !== "maker") return null;
  // A spent budget says who can fund it: a person, or an agent that wasn't told, and it's the person's.
  return row.cause === "budget" && row.about !== `account:${row.creatorId}`
    ? null
    : row.creatorId;
}

/** The person whose move it is, with no agent able to make it. */
function personOf(
  entity: Tenant.Context["entity"],
  row: NeedsSql.Row,
): number | null {
  // An organization asked as a whole is nobody in particular.
  return row.needsWho !== null &&
    !isAgentId(row.needsWho) &&
    !(entity.kind === "Organization" && row.needsWho === entity.tenantId)
    ? row.needsWho
    : headOf(entity, row);
}

function agentOf(row: NeedsSql.Row, need: Needs.Need): Needs.Agent {
  const asked = need === "asks" && row.runAsks === null;
  return {
    agentId: row.agentId,
    need,
    why: need === "asks" ? (asked ? Needs.GOAL : row.asksOn) : row.cause,
    since:
      (need === "asks"
        ? asked
          ? row.claimedAt
          : row.asksAt
        : row.cause === null
          ? row.runSince
          : row.incidentSince) ?? row.changedAt,
    until: need === "waits" ? row.until : null,
    lead: leadOf(row),
  };
}

/** How things stand here for `person`: at most two pages of rows, and the agents whose move it might be. */
function standing(
  sql: SqlStorage,
  entity: Tenant.Context["entity"],
  person: number,
): Needs.Standing {
  const most = Needs.MAX_COUNTED + 1;
  const below = NeedsSql.selectBelow(sql, person, most);
  // The chain of one made a moment ago isn't here yet: in a person's own Tenant it's theirs all the same.
  const unplaced =
    entity.kind === "User" && entity.tenantId === person
      ? NeedsSql.selectBelow(sql, null, most)
      : [];
  const asking = NeedsSql.selectAsking(sql, person, most);
  const rows = new Map(
    [...below, ...unplaced, ...asking].map((r) => [r.agentId, r]),
  );
  const leads = [
    ...new Set(
      [...rows.values()].flatMap((r) => {
        const lead = leadOf(r);
        return lead === null ? [] : [lead];
      }),
    ),
  ];
  const acting = new Set(
    NeedsSql.selectActing(sql, leads)
      .filter(Needs.canAct)
      .map((a) => a.accountId),
  );
  const counts = { ...Needs.NO_COUNTS };
  const theirs: Needs.Agent[] = [];
  for (const row of rows.values()) {
    if (!Needs.isNeed(row.needs)) continue;
    const agent = agentOf(row, row.needs);
    if (agent.lead !== null && acting.has(agent.lead)) continue;
    if (personOf(entity, row) !== person) continue;
    counts[agent.need]++;
    theirs.push(agent);
  }
  const rank = (a: Needs.Agent): number => Needs.NEEDS.indexOf(a.need);
  const before = (a: Needs.Agent, b: Needs.Agent): number =>
    a.since === b.since ? a.agentId - b.agentId : a.since - b.since;
  theirs.sort((a, b) => (a.need === b.need ? before(a, b) : rank(a) - rank(b)));
  const untils = theirs.flatMap((a) => (a.until === null ? [] : [a.until]));
  return {
    agents: theirs.slice(0, Needs.MAX_NAMED),
    counts,
    waitsUntil: untils.length === 0 ? null : Math.min(...untils),
    more:
      below.length === most ||
      unplaced.length === most ||
      asking.length === most,
  };
}

/** needs/tell: tell `person` how things stand here, unless that's what they were last told. No calls. */
function tell(context: Tenant.Context, person: number, now: number): void {
  const { sql, entity, storage } = context;
  storage.transactionSync(() => {
    const stands = standing(sql, entity, person);
    const body = Needs.isNone(stands) ? null : JSON.stringify(stands);
    if (body === NeedsSql.selectSent(sql, person)) return;
    NeedsSql.putSent(sql, person, body);
    if (person === entity.tenantId)
      NeedsSql.putTold(sql, person, entity.tenantId, body);
    else ViewsOps.needsTold(context, person, stands, now);
  });
}

/** The last word of each Tenant about `accountId`'s agents, at that person's own. */
function told(sql: SqlStorage, accountId: number): Needs.Answer {
  return {
    standings: NeedsSql.selectTold(sql, accountId).map((r) => {
      const stands = Needs.standingOf(JSON.parse(r.body));
      if (stands === null) throw new Error("needs_told: a body that isn't one");
      return { sourceId: r.sourceId, ...stands };
    }),
  };
}

export { standing, tell, told };
