// The stop aspect's ops: who may stop an agent and who may undo it, and the stop as others are told
// it. Stopping and starting themselves are the session aspect's (session-ops.ts), which holds the
// session and its runner.
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as PermissionOps from "../question/permission-ops.ts";
import * as OwedOps from "../session/owed-ops.ts";
import * as WaitingStartQueue from "../waiting-start/waiting-start-queue.ts";
import * as Stop from "./stop.ts";
import * as StopSql from "./stop-sql.ts";

const RANKS: readonly Stop.Rank[] = ["agent", "person", "owner"];

/**
 * Who the caller is to this agent, to stop or start it: an agent in its chain; its person owner; for
 * an organization's, an owner of it, or a person in the agent's chain while they're a member (its
 * Tenant says both, 1); or a site administrator (their own Account, 1). An organization's owner is
 * that first, even for an agent they made: their stop is the organization's. A peer agent outside
 * its chain neither stops nor starts it (githost#530).
 * 404 for anyone else, the agent included, as if there were no such agent. Never on a fine-grained
 * token.
 */
async function standingOf(
  access: Account.ContextAccess,
): Promise<Stop.Standing> {
  const { entity } = access.context;
  const principal = AccountOps.principalOf(access);
  if (
    entity.type !== "Bot" ||
    principal === undefined ||
    principal.id === entity.accountId
  )
    throw notFound();
  AccountOps.requireFullCredential(access);
  const { id, login } = principal;
  const chain = chainOf(access.context);
  if (principal.kind === "agent") {
    if (chain.includes(id)) return { id, login, rank: "agent" };
    throw notFound();
  }
  if (id === entity.ownerId) return { id, login, rank: "person" };
  // A person's agent is headed by its owner; an organization's, by the person who made the first.
  if (chain.at(-1) !== entity.ownerId) {
    const org = await AccountOps.orgStandingOf(access, entity.ownerId, id);
    if (org.owner) return { id, login, rank: "owner" };
    if (org.member && chain.includes(id)) return { id, login, rank: "person" };
  }
  if (await AccountOps.letInAsAdmin(access))
    return { id, login, rank: "person", admin: true };
  throw notFound();
}

/**
 * What each of `people` is to this agent, as standingOf would find them had they asked by hand, or
 * null for one who couldn't start it: an agent in its chain; its person owner; for an organization's,
 * an owner of it, or a member in the agent's chain (one call for them all). A site administrator
 * counts for nothing here: a mod borrows no one's administration. For a mod's start (startByMod), and an assignment's.
 * SessionOps' isReader is the same rule, and what New issue says before an agent is assigned rests on that.
 */
async function standingsOf(
  access: Account.ContextAccess,
  people: readonly {
    readonly id: number;
    readonly kind: "user" | "agent";
    readonly login: string;
  }[],
): Promise<(Stop.Standing | null)[]> {
  const { entity } = access.context;
  if (entity.type !== "Bot") return people.map(() => null);
  const chain = chainOf(access.context);
  const orgOwned = chain.at(-1) !== entity.ownerId;
  const asked = orgOwned
    ? people.filter((p) => p.kind === "user" && p.id !== entity.ownerId)
    : [];
  const org = await AccountOps.orgStandingsOf(
    access,
    entity.ownerId,
    asked.map((p) => p.id),
  );
  return people.map(({ id, kind, login }): Stop.Standing | null => {
    if (id === entity.accountId) return null;
    if (kind === "agent")
      return chain.includes(id) ? { id, login, rank: "agent" } : null;
    if (id === entity.ownerId) return { id, login, rank: "person" };
    if (orgOwned && org.owners.has(id)) return { id, login, rank: "owner" };
    if (orgOwned && org.members.has(id) && chain.includes(id))
      return { id, login, rank: "person" };
    return null;
  });
}

const notFound = (): HttpError =>
  new HttpError({ status: 404, message: "Not Found" });

function chainOf(context: Account.Context): readonly number[] {
  return (
    AgentsSql.selectTree(context.sql, context.entity.accountId)?.chain ?? []
  );
}

/**
 * What stops the agent, if anything does: its own stop, or one it's under with the agents around it.
 * The most senior's of several (StopSql.selectMark).
 */
function markOf(
  context: Account.Context,
): Stop.Mark | Stop.TreeMark | undefined {
  return StopSql.selectMark(context.sql, context.entity.accountId);
}

/** The agent's own stop, if one stands: not one it's under with the agents around it. */
function ownOf(context: Account.Context): Stop.Mark | undefined {
  return StopSql.selectOwn(context.sql, context.entity.accountId);
}

/**
 * How the agent stands changed: each top whose stop it's under hears it as it is then (`stop/told`).
 * `roots`: those whose stop was just taken off it, too. In the caller's transaction.
 */
function tellRoots(
  context: Account.Context,
  roots: readonly number[] = [],
): void {
  if (context.entity.type !== "Bot") return;
  const { accountId } = context.entity;
  const under = StopSql.selectTrees(context.sql, accountId).map(
    (t) => t.root.id,
  );
  // Itself among them, when it's a top: its own row in the walk is kept as its others' are.
  for (const root of new Set([...under, ...roots]))
    QueueSql.enqueue(
      context.sql,
      { type: "stop/told", root },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

/** The stop as the agent's seal is told it. */
function factOf(context: Account.Context): Stop.Fact | null {
  const mark = markOf(context);
  return mark === undefined ? null : { at: mark.at, by: mark.by.login };
}

/** The stop as whoever stops it is answered, and its home Tenant is told it (account/standing): with why. */
function homeFactOf(context: Account.Context): Stop.Said | null {
  const mark = markOf(context);
  return mark === undefined ? null : said(mark);
}

const said = (mark: Stop.Mark | Stop.TreeMark): Stop.Said => ({
  at: mark.at,
  by: mark.by.login,
  why: mark.why,
  top: "root" in mark ? mark.root.login : null,
});

/** Every stop that stands on the agent: its own first, then those it's under with others, newest first. */
function standingStops(context: Account.Context): readonly Stop.Said[] {
  return marksOf(context).map(said);
}

/** Every stop on the agent: its own first, then those it's under with others, newest first. */
function marksOf(
  context: Account.Context,
): readonly (Stop.Mark | Stop.TreeMark)[] {
  const { sql, entity } = context;
  const own = StopSql.selectOwn(sql, entity.accountId);
  return [
    ...(own === undefined ? [] : [own]),
    ...StopSql.selectTrees(sql, entity.accountId),
  ];
}

/**
 * How `who` compares with whoever made the stop: above 0 over them, 0 level, below 0 under. Between
 * two agents, the higher in the chain; one no longer in it is under every other.
 */
function compare(
  context: Account.Context,
  who: Stop.Standing,
  by: Stop.Standing,
): number {
  const ranked = RANKS.indexOf(who.rank) - RANKS.indexOf(by.rank);
  if (ranked !== 0 || who.rank !== "agent" || who.id === by.id) return ranked;
  const chain = chainOf(context);
  return chain.indexOf(who.id) - chain.indexOf(by.id);
}

/**
 * Stop the agent by itself for `who`, beside any stop it's under with others, saying `why`, over a stop by someone under them; one by anyone else stands as it is,
 * so stopping again changes nothing and takes no one's stop from them. True when it changed. Call it
 * in the transaction that raises the version.
 */
function putStop(
  context: Account.Context,
  who: Stop.Standing,
  why: string,
  now: number,
): boolean {
  const held = ownOf(context);
  if (held !== undefined && compare(context, who, held.by) <= 0) return false;
  const mark = { at: now, by: who, why };
  StopSql.putMark(context.sql, context.entity.accountId, mark);
  // What waited for somewhere to run waits no more: starting it again is somebody's to press.
  WaitingStartQueue.end(context, null, Date.now());
  OwedOps.lookNow(context);
  PermissionOps.suspended(context, Date.now());
  auditStop(context, held ?? null, mark);
  tellRoots(context);
  return true;
}

/**
 * Lift the agent's own stop, from a start (`sessionId`, the session it starts) or a lift (''). True
 * when one stood. Call it under an act (AuditActs), in the transaction that raises the version.
 */
function lift(context: Account.Context, sessionId: string): boolean {
  const held = ownOf(context);
  const lifted = StopSql.liftMark(
    context.sql,
    context.entity.accountId,
    sessionId,
  );
  if (lifted && held !== undefined) {
    PermissionOps.stopMoved(context, Date.now());
    auditStop(context, held, null);
    tellRoots(context);
  }
  return lifted;
}

/**
 * Put back the stop the start of `sessionId` lifted, its start undone. False when it lifted none, or
 * one came since. Call it under an act.
 */
function restore(context: Account.Context, sessionId: string): boolean {
  const restored = StopSql.restoreMark(
    context.sql,
    context.entity.accountId,
    sessionId,
  );
  const mark = restored ? ownOf(context) : undefined;
  if (mark !== undefined) {
    PermissionOps.stopMoved(context, Date.now());
    auditStop(context, null, mark);
    tellRoots(context);
  }
  return restored;
}

/**
 * The stop as the audit log has it (@githost/lib/audit): when, by whose id, as what. Never the why,
 * which is free text, nor a login, which is a name.
 */
function auditStop(
  context: Account.Context,
  before: Stop.Mark | null,
  after: Stop.Mark | null,
): void {
  const state = (m: Stop.Mark | null): Audit.State | null =>
    m === null ? null : { at: m.at, by: m.by.id, rank: m.by.rank };
  const agent = context.entity.accountId;
  AuditSql.entry(context.sql, {
    what: "stop",
    who: { kind: "account", id: agent },
    on: { kind: "agent", id: agent },
    before: state(before),
    after: state(after),
  });
}

/**
 * Is the stop that stands the one its organization put when the person at the top of its chain left
 * (SessionOps.stopCreatorLeft)?
 */
function isCreatorLeft(context: Account.Context): boolean {
  const mark = ownOf(context);
  return (
    mark !== undefined &&
    mark.by.id === context.entity.ownerId &&
    mark.by.rank === "owner" &&
    mark.why === Stop.CREATOR_LEFT_WHY
  );
}

/**
 * The agent's chain moves from `before` to `after`: an adopt, or one above it adopted. When the person
 * at its top changes, a stop its creator's leaving put is lifted, since it answers to someone else
 * now. True when one was. Call it under an act, in the transaction that raises the version.
 */
function liftCreatorLeft(
  context: Account.Context,
  before: readonly number[],
  after: readonly number[],
): boolean {
  if (before.at(-1) === after.at(-1) || !isCreatorLeft(context)) return false;
  return lift(context, "");
}

/** What an audit entry says of a stop it's under with others: the top it began at, too. */
const treeState = (m: Stop.TreeMark | undefined): Audit.State | null =>
  m === undefined
    ? null
    : { at: m.at, by: m.by.id, rank: m.by.rank, with: m.root.id };

/**
 * Put the agent under the stop from `mark.root`. True when it changed: asked again, it stands as it is.
 * Call it under an act, in the transaction that raises the version.
 */
function putTree(context: Account.Context, mark: Stop.TreeMark): boolean {
  const { sql, entity } = context;
  const held = treeOf(context, mark.root.id);
  if (
    held !== undefined &&
    held.at === mark.at &&
    held.by.id === mark.by.id &&
    held.by.rank === mark.by.rank
  )
    return false;
  StopSql.putTree(sql, entity.accountId, {
    ...mark,
    // Its session was ended the first time this reached it.
    resume: held?.resume ?? mark.resume,
    outside: held?.outside ?? mark.outside,
  });
  WaitingStartQueue.end(context, null, Date.now());
  OwedOps.lookNow(context);
  PermissionOps.suspended(context, Date.now());
  auditTree(context, treeState(held), treeState(mark));
  return true;
}

/** The stop from `rootId` this agent is under, if it is. */
function treeOf(
  context: Account.Context,
  rootId: number,
): Stop.TreeMark | undefined {
  return StopSql.selectTrees(context.sql, context.entity.accountId).find(
    (t) => t.root.id === rootId,
  );
}

/**
 * Take the stop from `rootId` off the agent. The session it ended goes on once nothing else stops the
 * agent: another such stop still on it keeps that to do; answered when none is and it has no stop of
 * its own. Undefined: it wasn't under that one. Call it under an act, in the transaction that raises
 * the version.
 */
function liftTree(
  context: Account.Context,
  rootId: number,
): { readonly resume: string | null } | undefined {
  const { sql, entity } = context;
  const held = treeOf(context, rootId);
  if (held === undefined) return undefined;
  StopSql.deleteTree(sql, entity.accountId, rootId);
  PermissionOps.stopMoved(context, Date.now());
  auditTree(context, treeState(held), null);
  const [next] = StopSql.selectTrees(sql, entity.accountId);
  if (next !== undefined) {
    if (held.resume !== null && next.resume === null)
      StopSql.putTree(sql, entity.accountId, { ...next, resume: held.resume });
    return { resume: null };
  }
  return { resume: ownOf(context) === undefined ? held.resume : null };
}

function auditTree(
  context: Account.Context,
  before: Audit.State | null,
  after: Audit.State | null,
): void {
  const agent = context.entity.accountId;
  AuditSql.entry(context.sql, {
    what: "stop",
    who: { kind: "account", id: agent },
    on: { kind: "agent", id: agent },
    before,
    after,
  });
}

/**
 * The agent is being retired by `who` while its session runs: it's stopped too, so all it can still
 * do is save its work. A stop that stands already is kept. Nobody lifts it: it's retired for good.
 */
function putRetired(
  context: Account.Context,
  who: { readonly id: number; readonly login: string },
  now: number,
): void {
  if (ownOf(context) !== undefined) return;
  StopSql.putMark(context.sql, context.entity.accountId, {
    at: now,
    by: { id: who.id, login: who.login, rank: "person" },
    why: "retired",
  });
}

/**
 * `who` may undo the stop that stands: whoever made it, someone level with them, or someone above.
 * So a person's is undone only by a person, an organization owner's only by one, and an agent's by
 * it, by one above it or by a person. 403 `stopped` otherwise, naming who stopped it and who can.
 */
function requireMayLift(
  context: Account.Context,
  who: Stop.Standing,
  mark: Stop.Mark,
): void {
  if (compare(context, who, mark.by) >= 0) return;
  throw new HttpError({
    status: 403,
    type: "stopped",
    message:
      mark.by.login +
      " stopped " +
      context.entity.login +
      ", so only " +
      {
        owner: "an owner of its organization",
        person: "a person who may run it",
        agent: mark.by.login + ", an agent above it or a person",
      }[mark.by.rank] +
      " can start it again",
  });
}

/**
 * A start asked for when the stops on it were `before`: refused when any came since, from whichever
 * agent above it, which it doesn't undo (409 `stopped-meanwhile`).
 */
function requireSameStops(
  context: Account.Context,
  before: readonly (Stop.Mark | Stop.TreeMark)[],
): void {
  const from = (m: Stop.Mark | Stop.TreeMark) =>
    "root" in m ? m.root.id : undefined;
  const now = marksOf(context).find(
    (m) =>
      !before.some(
        (b) => b.at === m.at && b.by.id === m.by.id && from(b) === from(m),
      ),
  );
  if (now !== undefined)
    throw new HttpError({
      status: 409,
      type: "stopped-meanwhile",
      message:
        now.by.login + " stopped it while it was starting: start it again",
    });
}

/**
 * GET /stop/standing: whether this agent may use its saved keys now, from its own rows. On the engine's claim
 * for it alone: any other agent's is 404, as if this one weren't here.
 */
function keyStanding(access: Account.ContextAccess): Stop.KeyStanding {
  const { caller, context } = access;
  const { entity } = context;
  const asked =
    caller.kind === "claims" &&
    caller.opened.claims.kind === "service" &&
    caller.opened.claims.acting.kind === "for"
      ? caller.opened.claims.acting.id
      : undefined;
  if (entity.type !== "Bot" || asked !== entity.accountId) throw notFound();
  if (entity.revokedAt !== null || entity.retiredAt !== null)
    return { may: false, why: "agent" };
  return markOf(context) === undefined
    ? { may: true, homeId: entity.ownerId }
    : { may: false, why: "stopped" };
}

export {
  compare,
  factOf,
  homeFactOf,
  isCreatorLeft,
  keyStanding,
  lift,
  liftCreatorLeft,
  liftTree,
  markOf,
  marksOf,
  ownOf,
  putRetired,
  putStop,
  putTree,
  requireMayLift,
  requireSameStops,
  restore,
  standingOf,
  standingStops,
  standingsOf,
  tellRoots,
  treeOf,
};
