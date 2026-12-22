// The access set's acts in the repository owner's Tenant (docs/contributing/access.md): an agent's path on what
// it's given, "all of <owner>'s repositories", and a withdrawal that cascades in the same act: the
// agent's own row goes and one mark refuses the repository to everything below its path from that
// moment (reach-sql.ts agentRank), then the queue deletes the subtree's rows a page at a time and
// clears the mark.
import type { SqlStorage } from "@cloudflare/workers-types";
import { agentLineage, isAgentId } from "@githost/directory/read";
import * as AuditSql from "@githost/lib/audit-sql";
import { creatorPath, idsOf, MAX_PATH_DEPTH } from "@githost/lib/creator-path";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as AuditActs from "../audit-acts.ts";
import type * as Tenant from "../tenant.ts";
import * as ViewsOps from "../views/views-ops.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as TenantClient from "../tenant-client.ts";
import * as AccessSetSql from "./access-set-sql.ts";
import type * as Reach from "./reach.ts";
import * as ReachAgentToldOps from "./reach-agent-told-ops.ts";
import { isNoGrant, lastInTurn, storedGrant } from "./reach-grant.ts";
import * as ReachSql from "./reach-sql.ts";
import * as TeamRanksOps from "./team-ranks-ops.ts";

/** Rows one cascade step looks at: each agent below has a row or two here, so about a page of agents. */
const CASCADE_PAGE = 50;

/** The queued cascade step: one page of the oldest mark's subtree. Coalesced: one is queued while marks live. */
interface WithdrawnMessage {
  readonly type: "reach/withdrawn";
  /** Looking for paths, from this agent id on (learnPaths); null once they've been looked at. */
  readonly learned: number | null;
}

/**
 * An agent's creator path, from this Tenant's copy of its tree, else the directory's (one read), else
 * as a row of its here carries it; null for a person, or for an agent whose makers none of them knows
 * (its next request here fills it).
 */
async function pathOf(
  context: Tenant.Context,
  accountId: number,
): Promise<string | null> {
  if (!isAgentId(accountId)) return null;
  const held =
    AccessSetSql.selectLineage(context.sql, accountId) ??
    (await agentLineage(context.directory, accountId, MAX_PATH_DEPTH));
  return held === undefined
    ? AccessSetSql.pathTo(context.sql, accountId, accountId)
    : creatorPath(held.ownerId, held.chain, accountId, isAgentId);
}

/** How long after a request that names other makers than an agent's rows do its path is looked up. */
const MOVED_WAIT_MS = 60_000;

/**
 * On an agent's request here, its path onto rows that don't carry one yet, from what its seal says
 * (its owner and chain): two point reads, and a write only the first time. Where they carry another,
 * it moved, and its path is looked up.
 */
function fillPathOnUse(
  context: Tenant.Context,
  repoId: number,
  accountId: number,
  ownerId: number | null,
  chain: readonly number[],
): void {
  if (!isAgentId(accountId) || ownerId === null) return;
  const { sql } = context;
  const held = AccessSetSql.heldPaths(sql, repoId, accountId);
  if (held.length === 0) return;
  const path = creatorPath(ownerId, chain, accountId, isAgentId);
  if (held.includes(null)) AccessSetSql.fillPath(sql, repoId, accountId, path);
  // Moved, as its seal has it. A seal can be older than the move, so which is so is asked (movedStep).
  // At its home, auth's stream says so. A minute on, so the requests an old seal still makes share one
  // lookup: its home has told this Tenant by then.
  if (
    ownerId !== context.entity.tenantId &&
    held.some((p) => p !== null && p !== path)
  )
    QueueSql.ensure(
      sql,
      {
        type: "reach/moved",
        agentId: accountId,
        tenantId: null,
      } satisfies MovedMessage,
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + MOVED_WAIT_MS,
      },
    );
}

/**
 * Queue the cascade's next step, unless marks were live already (one is queued then). Behind
 * `reach/forget`: the mark refuses already, so telling the repositories that hold an older answer is
 * what a withdrawal waits for, and the rows going is tidying.
 */
function arm(context: Tenant.Context, wasLive: boolean, now: number): void {
  if (wasLive) return;
  QueueSql.enqueue(
    context.sql,
    { type: "reach/withdrawn", learned: 0 } satisfies WithdrawnMessage,
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/**
 * In an act in force: `repoId` (0: every repository here) withdrawn from everything below `path`,
 * or capped at `role`. One mark, and the cascade queued. The agent's own row is the caller's.
 */
function withdrawBelow(
  context: Tenant.Context,
  repoId: number,
  path: string,
  role: Reach.Role | null,
  now: number,
  excepts = false,
): void {
  const { sql } = context;
  const wasLive = AccessSetSql.withdrawalsLive(sql) > 0;
  AccessSetSql.insertWithdrawal(
    sql,
    repoId,
    path,
    role,
    now,
    AuditSql.currentCause(sql),
    excepts,
  );
  arm(context, wasLive, now);
}

/**
 * After an agent's collaborator row on `repoId` was removed or lowered to `role` (null: removed), in
 * the same act: what it held there is taken from every agent below it too. Its path is its row's,
 * else found (pathOf, before the act). Nothing below: no mark.
 */
function cascadeFrom(
  context: Tenant.Context,
  repoId: number,
  path: string | null,
  role: Reach.Role | null,
  now: number,
  excepts = false,
): void {
  if (path === null) return;
  withdrawBelow(context, repoId, path, role, now, excepts);
}

/** Agents whose paths one step asks the directory for, one read each: at most the Tenant's alarm's budget. */
const PATHS_PAGE = 4;

/**
 * Before a cascade's page: the paths of agents' rows here that don't carry one yet (their makers
 * weren't known here), so a mark reaches them too. One page an alarm, by the agent's id; one
 * the directory doesn't know stays as it is, and its next request says its makers. The id to go on
 * from, or null when every one has been looked at.
 */
async function learnPaths(
  context: Tenant.Context,
  after: number,
): Promise<number | null> {
  const ids = AccessSetSql.pathless(context.sql, after, PATHS_PAGE);
  const paths = await Promise.all(
    ids.map(async (id) => [id, await pathOf(context, id)] as const),
  );
  for (const [id, path] of paths)
    if (path !== null) AccessSetSql.fillPaths(context.sql, id, path);
  return ids.length === PATHS_PAGE ? (ids.at(-1) ?? null) : null;
}

/**
 * `reach/withdrawn`: the next of the cascade: paths still to learn, then one page (step).
 */
async function withdrawn(
  context: Tenant.Context,
  m: WithdrawnMessage,
  now: number,
): Promise<StepDone> {
  if (m.learned !== null) {
    const after = await learnPaths(context, m.learned);
    if (after !== null) {
      QueueSql.enqueue(
        context.sql,
        { type: "reach/withdrawn", learned: after } satisfies WithdrawnMessage,
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
      );
      return { changed: 0, more: true };
    }
  }
  return step(context, now);
}

/**
 * Whether an agent whose row a mark deletes is kept out of that repository until someone gives it a role
 * there. Always for a mark on that one. For a mark on every repository, only where its "all of" row is
 * newer than the mark and so stays: its own row decided there alone, and "all of" mustn't give more.
 * Otherwise nothing's kept out, so "all of" given again later reaches every repository.
 */
function keepsOut(
  sql: SqlStorage,
  mark: AccessSetSql.WithdrawalRow,
  accountId: number,
): boolean {
  if (mark.repoId !== 0) return true;
  const all = AccessSetSql.selectAgentAll(sql, accountId);
  return all !== undefined && all.givenAt > mark.at;
}

/**
 * A page of a mark's cascade, audited as one entry (githost#686): the agents it took a role from, or
 * lowered, below the agent the mark names, on its repository or, for all of them, the owner. Its rows'
 * own triggers stood aside for it (AccessSetSql.auditQuiet). Nothing when the page took nothing.
 */
function auditPage(
  context: Tenant.Context,
  mark: AccessSetSql.WithdrawalRow,
  accounts: readonly number[],
): void {
  const above = idsOf(mark.path).at(-1);
  if (accounts.length === 0 || above === undefined) return;
  AuditSql.entry(context.sql, {
    what: "role-below",
    who: { kind: "account", id: above },
    on:
      mark.repoId === 0
        ? { kind: "account", id: context.entity.tenantId }
        : { kind: "repository", id: mark.repoId },
    before: { accounts },
    after: mark.role === null ? null : { role: mark.role, accounts },
  });
}

/** What one step did: rows taken or lowered, and whether marks are left. */
interface StepDone {
  readonly changed: number;
  readonly more: boolean;
}

/** Whether `mark` takes a row given at `givenAt` with `role`: given by then, and more than it leaves. */
const takes = (
  mark: AccessSetSql.WithdrawalRow,
  role: Reach.Role,
  givenAt: number,
): boolean =>
  givenAt <= mark.at &&
  AccessSetSql.rankOf(role) > AccessSetSql.rankOf(mark.role);

/**
 * An agent below the one a mark names is to hear, in one line that never wakes it, that its role on `repoId`
 * (null: all of the owner's) went or was lowered because that agent's did, and who did it (githost#686): noted
 * in `below`, which the act queues as one message (queueBelow). Not a person's mark (one who left), nor the
 * named agent's own rows.
 */
function tellBelow(
  mark: AccessSetSql.WithdrawalRow,
  below: ReachAgentToldOps.BelowAgent[],
  accountId: number,
  repoId: number | null,
  from: Reach.Role,
): void {
  const came = idsOf(mark.path).at(-1);
  if (came === undefined || !isAgentId(came) || came === accountId) return;
  below.push({ accountId, repoId, from });
}

/** In a mark's act: the agents below noted by tellBelow, told in one queued message. */
function queueBelow(
  context: Tenant.Context,
  mark: AccessSetSql.WithdrawalRow,
  below: readonly ReachAgentToldOps.BelowAgent[],
): void {
  const came = idsOf(mark.path).at(-1);
  if (came === undefined) return;
  ReachAgentToldOps.queueBelow(context, {
    came,
    to: mark.role,
    by: mark.cause?.by?.id ?? null,
    at: mark.at,
    agents: below,
  });
}

/** In a mark's act: one collaborator row under it goes, or is lowered to its cap. Whether it changed. */
function takeRow(
  context: Tenant.Context,
  mark: AccessSetSql.WithdrawalRow,
  row: AccessSetSql.BelowRow,
  below: ReachAgentToldOps.BelowAgent[],
  now: number,
): boolean {
  const { sql } = context;
  if (mark.repoId !== 0 && row.repoId !== mark.repoId) return false;
  if (!takes(mark, row.role, row.givenAt)) return false;
  if (mark.role === null) {
    ReachSql.removeAccess(sql, row.repoId, row.accountId);
    if (keepsOut(sql, mark, row.accountId))
      ReachSql.shutOut(sql, row.repoId, row.accountId);
  } else AccessSetSql.lowerAccess(sql, row.repoId, row.accountId, mark.role);
  ViewsOps.grantChanged(context, row.repoId, row.accountId, mark.role, now);
  tellBelow(mark, below, row.accountId, row.repoId, row.role);
  return true;
}

/**
 * In a mark's act: one "all of" row under it. For a mark on every repository it goes, or is lowered. For
 * one repository, its holder is kept out of it, or given the lower role there, unless a row of its own
 * there decides already (takeRow's). Whether anything changed.
 */
function takeAll(
  context: Tenant.Context,
  mark: AccessSetSql.WithdrawalRow,
  row: AccessSetSql.AgentAllRow,
  below: ReachAgentToldOps.BelowAgent[],
  now: number,
): boolean {
  const { sql } = context;
  const { repoId, role: cap } = mark;
  if (repoId === 0) {
    if (!takes(mark, row.role, row.givenAt)) return false;
    if (cap === null) AccessSetSql.deleteAgentAll(sql, row.accountId);
    else AccessSetSql.lowerAgentAll(sql, row.accountId, cap);
    tellBelow(mark, below, row.accountId, null, row.role);
    return true;
  }
  if (
    row.givenAt > mark.at ||
    ReachSql.selectAccess(sql, repoId, row.accountId) !== undefined
  )
    return false;
  if (cap === null) {
    const out = ReachSql.shutOut(sql, repoId, row.accountId);
    if (out) tellBelow(mark, below, row.accountId, repoId, row.role);
    return out;
  }
  if (
    !takes(mark, row.role, row.givenAt) ||
    ReachSql.isShutOut(sql, repoId, row.accountId)
  )
    return false;
  giveRow(
    context,
    repoId,
    row.accountId,
    cap,
    row.creatorPath ?? mark.path,
    now,
    row,
  );
  tellBelow(mark, below, row.accountId, repoId, row.role);
  return true;
}

/** Whether a mark reaches "all of" rows: each on every repository, and one on a repository that was held through it. */
const reachesAll = (mark: AccessSetSql.WithdrawalRow): boolean =>
  mark.repoId === 0 || mark.excepts;

/** Whether a mark takes the collaborator rows of the agent it names too (withdrawOwn), not only those below. */
const takesOwn = (mark: AccessSetSql.WithdrawalRow): boolean =>
  mark.repoId === 0 && mark.excepts;

/**
 * `reach/withdrawn`: one page of the oldest mark's subtree, after what a person who left held themselves
 * (their places on teams, then their own rows and invitations). A row below it given before the mark is
 * deleted (or lowered to its cap), audited as following from the withdrawal's act, and its holder's
 * home told; then the cursor moves past the page. A short page of collaborator rows moves on to the
 * "all of" rows, where the mark reaches them; a short page there clears the mark. The next step is
 * queued while any mark is left.
 */
function step(context: Tenant.Context, now: number): StepDone {
  const { sql } = context;
  const mark = AccessSetSql.oldestWithdrawal(sql);
  if (mark === undefined) return { changed: 0, more: false };
  const changed = AuditActs.following(
    context,
    now,
    "withdrawn-above",
    () => {
      let n = 0;
      const told = new Set<number>();
      const below: ReachAgentToldOps.BelowAgent[] = [];
      const took = (accountId: number): void => {
        told.add(accountId);
        n++;
      };
      // A person who left: their places on teams first, which the mark refuses whatever it keeps
      // (ReachSql.placeKept), a page a step, before anything else; the mark outlives every one.
      const leaver =
        mark.repoId === 0 && mark.role === null && mark.cursorRepo === null
          ? AccessSetSql.personAt(mark.path)
          : null;
      const places =
        leaver === null
          ? 0
          : ReachSql.removeLeftPlaces(sql, leaver, mark.at, CASCADE_PAGE);
      // Then their own rows and invitations, gone a page at a time.
      const person = takesOwn(mark) ? AccessSetSql.personAt(mark.path) : null;
      if (places > 0) {
        // A step deletes one kind of page: the next looks for more places, and goes on when there are none.
        n += places;
        TeamRanksOps.queueIfDue(context, now);
      } else if (person !== null && mark.cursorRepo === null) {
        // Their own rows a page a step, each audited as itself; then their invitations, a page a step, so
        // no step writes both kinds of page (githost#686).
        const own = AccessSetSql.accessOf(sql, person, mark.at, CASCADE_PAGE);
        for (const row of own)
          if (takeRow(context, mark, row, below, now)) took(row.accountId);
        if (own.length === 0) {
          const invites = ReachSql.removeRepoInvitationsBy(
            sql,
            person,
            mark.at,
            CASCADE_PAGE,
          );
          for (const ended of invites)
            ViewsOps.uninvited(context, person, ended, now);
          if (invites.length < CASCADE_PAGE)
            AccessSetSql.setCursor(sql, mark, mark.path, 0);
        }
      } else if (mark.cursorRepo !== -1) {
        AccessSetSql.auditQuiet(sql);
        const rows = AccessSetSql.accessBelow(
          sql,
          mark.path,
          mark.cursorPath,
          // From its own rows on (no repository is 0), else from past them.
          mark.cursorRepo ?? (takesOwn(mark) ? 0 : null),
          CASCADE_PAGE,
        );
        for (const row of rows)
          if (takeRow(context, mark, row, below, now)) took(row.accountId);
        AccessSetSql.auditAloud(sql);
        auditPage(context, mark, [...told]);
        const last = rows.at(-1);
        if (rows.length === CASCADE_PAGE && last !== undefined)
          AccessSetSql.setCursor(sql, mark, last.creatorPath, last.repoId);
        else if (reachesAll(mark))
          AccessSetSql.setCursor(sql, mark, mark.path, -1);
        else AccessSetSql.deleteWithdrawal(sql, mark);
      } else {
        AccessSetSql.auditQuiet(sql);
        const rows = AccessSetSql.allBelow(
          sql,
          mark.path,
          mark.cursorPath,
          CASCADE_PAGE,
        );
        for (const row of rows)
          if (takeAll(context, mark, row, below, now)) took(row.accountId);
        AccessSetSql.auditAloud(sql);
        auditPage(context, mark, [...told]);
        const last = rows.at(-1);
        if (rows.length === CASCADE_PAGE && last?.creatorPath != null)
          AccessSetSql.setCursor(sql, mark, last.creatorPath, -1);
        else AccessSetSql.deleteWithdrawal(sql, mark);
      }
      queueBelow(context, mark, below);
      for (const accountId of told)
        ViewsOps.standingChanged(context, accountId, now);
      return n;
    },
    mark.cause,
  );
  const more = AccessSetSql.withdrawalsLive(sql) > 0;
  if (more)
    QueueSql.enqueue(
      sql,
      { type: "reach/withdrawn", learned: null } satisfies WithdrawnMessage,
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
    );
  return { changed, more };
}

/**
 * In an act in force: everything an agent or a person was given here goes, with everything below it, as
 * `accountId` leaves the organization. An agent of the organization's own answers to it, so its path isn't
 * below the person who made it, and it keeps its rows when they leave. It loses them when it's the one
 * leaving. `path`: an agent's, found before the act (pathOf). `keep`: a person keeps the roles they were
 * given by name, and their invitations to repositories; their agents still lose theirs.
 */
function left(
  context: Tenant.Context,
  accountId: number,
  path: string | null,
  now: number,
  keep: boolean,
): void {
  const { sql } = context;
  if (!isAgentId(accountId)) {
    withdrawBelow(
      context,
      0,
      AccessSetSql.ownerPath(accountId),
      null,
      now,
      !keep,
    );
    return;
  }
  AccessSetSql.deleteAgentAll(sql, accountId);
  if (path !== null) {
    // Its rows may not carry it yet, and the mark finds them by it.
    AccessSetSql.fillPaths(sql, accountId, path);
    withdrawBelow(context, 0, path, null, now, true);
    return;
  }
  // Nobody knows its makers, so there's no path to mark: its own rows go here, and one below it that
  // carries a path keeps its own.
  for (const repoId of ReachSql.heldRows(
    sql,
    accountId,
    0,
    Number.MAX_SAFE_INTEGER,
  )) {
    ReachSql.removeAccess(sql, repoId, accountId);
    ViewsOps.grantChanged(context, repoId, accountId, null, now);
  }
}

/** Most agents, or repositories, a count of what leaves with an account goes to. */
const LEAVING_COUNTED = 100;

/** How many of a leaving person's repositories are named. */
const LEAVING_NAMED = 2;

/**
 * What goes with `accountId`, if it leaves (left): how many agents below it hold anything here, whoever
 * in its line made them, and the repositories a person was given by name. No agents for one whose makers
 * nobody knows, which leaves alone.
 */
async function leaving(
  context: Tenant.Context,
  accountId: number,
): Promise<Reach.Leaving> {
  const path = isAgentId(accountId)
    ? await pathOf(context, accountId)
    : AccessSetSql.ownerPath(accountId);
  const n =
    path === null
      ? 0
      : AccessSetSql.countHoldersBelow(context.sql, path, LEAVING_COUNTED + 1);
  const given = isAgentId(accountId)
    ? { n: 0, names: [] }
    : AccessSetSql.givenTo(
        context.sql,
        accountId,
        LEAVING_COUNTED + 1,
        LEAVING_NAMED,
      );
  return {
    agents: Math.min(n, LEAVING_COUNTED),
    more: n > LEAVING_COUNTED,
    repositories: {
      count: Math.min(given.n, LEAVING_COUNTED),
      more: given.n > LEAVING_COUNTED,
      names: given.names,
    },
  };
}

/**
 * An agent's new path, put on its rows at a Tenant: at its own home as auth says it moved (moved), and
 * one message for each other Tenant it has a place at, which is told (`tenantId`). Null: here, looked up.
 */
interface MovedMessage {
  readonly type: "reach/moved";
  readonly agentId: number;
  readonly tenantId: number | null;
}

/**
 * Put `path` on an agent's rows here, every one at once, where they carry another: it answers to someone
 * else now, so a withdrawal from its new maker reaches it and one from its old maker doesn't. What was
 * already withdrawn or limited above it there, and hadn't reached its rows, is done to them first: moving
 * escapes nothing. The agents below it move by their own chains, seconds later; a withdrawal from its new
 * maker that has finished by then leaves them their rows.
 */
function movedHere(
  context: Tenant.Context,
  accountId: number,
  path: string,
  now: number,
): void {
  const { sql } = context;
  if (!AccessSetSql.hasOtherPath(sql, accountId, path)) return;
  for (const mark of AccessSetSql.withdrawals(sql)) {
    const rows = AccessSetSql.accessUnder(
      sql,
      accountId,
      mark.path,
      takesOwn(mark),
    );
    const all = reachesAll(mark)
      ? AccessSetSql.allUnder(sql, accountId, mark.path)
      : undefined;
    if (rows.length === 0 && all === undefined) continue;
    AuditActs.following(
      context,
      now,
      "withdrawn-above",
      () => {
        const below: ReachAgentToldOps.BelowAgent[] = [];
        for (const row of rows) takeRow(context, mark, row, below, now);
        if (all !== undefined) takeAll(context, mark, all, below, now);
        queueBelow(context, mark, below);
      },
      mark.cause,
    );
  }
  for (const m of QueueSql.messages<LimitedMessage>(sql, "reach/limited")) {
    // Where its path isn't known yet, that agent is somewhere on this one's.
    const above = m.path ?? AccessSetSql.pathTo(sql, accountId, m.accountId);
    if (above === null) continue;
    const row = AccessSetSql.accessUnder(sql, accountId, above, false).find(
      (r) => r.repoId === m.repoId,
    );
    const all = AccessSetSql.allUnder(sql, accountId, above);
    AuditActs.following(context, now, "withdrawn-above", () => {
      if (row !== undefined) {
        if (row.givenAt <= m.at) limitRow(context, m, accountId, now);
      } else if (all !== undefined) limitAll(context, m, all, above, now);
    });
  }
  AccessSetSql.setPaths(sql, accountId, path);
  ViewsOps.standingChanged(context, accountId, now);
}

/**
 * At an agent's home, in the transaction that takes its chain: it moved from `was`. Its rows here take its
 * new path, and each other Tenant it has a place at is told.
 */
function moved(
  context: Tenant.Context,
  accountId: number,
  was: ReturnType<typeof AccessSetSql.selectLineage>,
  now: number,
): void {
  const { sql } = context;
  const is = AccessSetSql.selectLineage(sql, accountId);
  if (was === undefined || is === undefined || !isAgentId(accountId)) return;
  const path = creatorPath(is.ownerId, is.chain, accountId, isAgentId);
  const old = creatorPath(was.ownerId, was.chain, accountId, isAgentId);
  // Adopted from one person by another: the same agents above it, if any.
  if (path === old) return;
  // A row that carries no path yet takes its old one first, so what's withdrawn above it finds it.
  AccessSetSql.fillPaths(sql, accountId, old);
  movedHere(context, accountId, path, now);
  for (const tenantId of AccessSetSql.tenantsOf(sql, accountId))
    if (tenantId !== context.entity.tenantId)
      QueueSql.ensure(
        sql,
        {
          type: "reach/moved",
          agentId: accountId,
          tenantId,
        } satisfies MovedMessage,
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
      );
}

/** `reach/moved`: one Tenant told an agent's path as it is now, or this one finding it out (MovedMessage). */
async function movedStep(
  context: Tenant.Context,
  m: MovedMessage,
  now: number,
): Promise<void> {
  const path = await pathOf(context, m.agentId);
  if (path === null) return;
  if (m.tenantId === null) {
    movedHere(context, m.agentId, path, now);
    return;
  }
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "made-copy", anonymous: true },
    rid: crypto.randomUUID(),
  });
  await TenantClient.moveAgent(
    { TenantDomain: context.env.TenantDomain, token },
    { tenantId: m.tenantId },
    m.agentId,
    path,
  );
}

/** `POST /reach/agents/:agentId/path` (repo `made-copy`, from the agent's home): its rows here take `path`. */
function moveTo(
  context: Tenant.Context,
  agentId: number,
  path: string,
  now: number,
): void {
  if (AccessSetSql.pathIds(path).at(-1) !== agentId)
    throw new Error("moved: the path isn't the agent's");
  movedHere(context, agentId, path, now);
}

/** A collaborator row's branch and path limits. */
type Limits = Pick<Reach.GrantPut, "refs" | "paths">;

/**
 * An agent's limits on `repoId` set or tightened: each row below `path` there given by `at` takes them,
 * a page a message, as a lowered role reaches them. The message carries them, so the agent retiring
 * meanwhile changes nothing; until it has run, a request below reads them off the agent's own row
 * (ReachOps.role asks every agent of the chain).
 */
interface LimitedMessage {
  readonly type: "reach/limited";
  readonly repoId: number;
  /** The agent limited, and its path: null until it's known (pathOf), asked again a while. */
  readonly accountId: number;
  readonly path: string | null;
  readonly waits: number;
  /** As WithdrawnMessage.learned: rows below without a path get one first, so the limits reach them. */
  readonly learned: number | null;
  readonly was: Limits;
  readonly is: Limits;
  readonly at: number;
  readonly cursorPath: string | null;
  readonly cursorRepo: number | null;
}

const sameLimit = (
  a: readonly string[] | null,
  b: readonly string[] | null,
): boolean => JSON.stringify(a) === JSON.stringify(b);

/** In an act in force: an agent's limits on `repoId` went from `was` to `is`. Nothing queued where neither is a new limit. */
function limitBelow(
  context: Tenant.Context,
  repoId: number,
  accountId: number,
  path: string | null,
  was: Limits,
  is: Limits,
  now: number,
): void {
  const limits = (k: keyof Limits): boolean =>
    is[k] !== null && !sameLimit(is[k], was[k]);
  if (!(limits("refs") || limits("paths"))) return;
  QueueSql.enqueue(
    context.sql,
    {
      type: "reach/limited",
      repoId,
      accountId,
      path,
      waits: 0,
      learned: 0,
      was,
      is,
      at: AccessSetSql.timeAfterMarks(context.sql, now),
      cursorPath: null,
      cursorRepo: null,
    } satisfies LimitedMessage,
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/**
 * What a row below keeps once the agent above it is limited to `is`: a limit it lacks, or had as that
 * agent did, is the new one; its own stays where it differs, and then it only reads (`differ`), since
 * whether one list of patterns is inside another isn't worked out.
 */
function limitedBy(
  row: Limits,
  was: Limits,
  is: Limits,
): { readonly limits: Limits; readonly differ: boolean } {
  let differ = false;
  const one = (k: keyof Limits): readonly string[] | null => {
    if (is[k] === null || sameLimit(is[k], row[k])) return row[k];
    if (row[k] === null || sameLimit(row[k], was[k])) return is[k];
    differ = true;
    return row[k];
  };
  const limits = { refs: one("refs"), paths: one("paths") };
  return { limits, differ };
}

/** How long a step of limits waits while a withdrawal's cascade runs. */
const LIMITED_WAIT_MS = 1_000;
/** How long between asks for a limited agent's unknown path, and how many: a month of them. */
const LIMITED_PATH_WAIT_MS = 3_600_000;
const LIMITED_PATH_WAITS = 720;

/**
 * `reach/limited`: one page of the rows below, then the next message while there are more: collaborator
 * rows, then the "all of" rows (`cursorRepo` -1), whose holders get a row of their own on this repository
 * with the limits. It waits for live withdrawals, whose cascade leaves a repository with a row of its own
 * to the collaborator rows it has passed.
 */
async function limited(
  context: Tenant.Context,
  m: LimitedMessage,
  now: number,
): Promise<void> {
  const { sql } = context;
  const next = (change: Partial<LimitedMessage>, at = now): void => {
    QueueSql.enqueue(sql, { ...m, ...change } satisfies LimitedMessage, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: at,
    });
  };
  const { path } = m;
  if (path === null) {
    // Its next request here says its makers (fillPathOnUse), or the directory comes to know them.
    const found =
      AccessSetSql.selectAccessPath(sql, m.repoId, m.accountId)?.creatorPath ??
      (await pathOf(context, m.accountId));
    if (found !== null) next({ path: found });
    else if (m.waits < LIMITED_PATH_WAITS)
      next({ waits: m.waits + 1 }, now + LIMITED_PATH_WAIT_MS);
    else
      console.error(
        "reach/limited: agent " +
          String(m.accountId) +
          "'s path never came to be known",
      );
    return;
  }
  if (m.learned !== null) {
    next({ learned: await learnPaths(context, m.learned) });
    return;
  }
  if (AccessSetSql.withdrawalsLive(sql) > 0) {
    next({}, now + LIMITED_WAIT_MS);
    return;
  }
  AuditActs.following(context, now, "withdrawn-above", () => {
    if (m.cursorRepo !== -1) {
      const rows = AccessSetSql.accessBelow(
        sql,
        path,
        m.cursorPath,
        m.cursorRepo,
        CASCADE_PAGE,
      );
      for (const row of rows)
        if (row.repoId === m.repoId && row.givenAt <= m.at)
          limitRow(context, m, row.accountId, now);
      const last = rows.at(-1);
      next(
        rows.length === CASCADE_PAGE && last !== undefined
          ? { cursorPath: last.creatorPath, cursorRepo: last.repoId }
          : { cursorPath: path, cursorRepo: -1 },
      );
      return;
    }
    const rows = AccessSetSql.allBelow(sql, path, m.cursorPath, CASCADE_PAGE);
    for (const row of rows) limitAll(context, m, row, path, now);
    const last = rows.at(-1);
    if (rows.length === CASCADE_PAGE && last?.creatorPath != null)
      next({ cursorPath: last.creatorPath, cursorRepo: -1 });
  });
}

/** In the step's act: an "all of" row below `path` is given a row of its own there, with the new limits. */
function limitAll(
  context: Tenant.Context,
  m: LimitedMessage,
  row: AccessSetSql.AgentAllRow,
  path: string,
  now: number,
): void {
  const { sql } = context;
  if (
    row.givenAt > m.at ||
    ReachSql.selectAccess(sql, m.repoId, row.accountId) !== undefined ||
    ReachSql.isShutOut(sql, m.repoId, row.accountId)
  )
    return;
  giveRow(
    context,
    m.repoId,
    row.accountId,
    row.role,
    row.creatorPath ?? path,
    now,
    row,
  );
  limitRow(context, m, row.accountId, now);
}

/** In the step's act: one row below takes the new limits (limitedBy). */
function limitRow(
  context: Tenant.Context,
  m: LimitedMessage,
  accountId: number,
  now: number,
): void {
  const { sql } = context;
  const held = ReachSql.selectAccess(sql, m.repoId, accountId);
  if (held === undefined) return;
  const own: Limits = {
    refs: ReachSql.patterns(held.refs),
    paths: ReachSql.patterns(held.paths),
  };
  const { limits, differ } = limitedBy(own, m.was, m.is);
  const role = differ ? "read" : held.role;
  if (
    role === held.role &&
    sameLimit(limits.refs, own.refs) &&
    sameLimit(limits.paths, own.paths)
  )
    return;
  AccessSetSql.limitAccess(sql, m.repoId, accountId, role, limits);
  ViewsOps.grantChanged(context, m.repoId, accountId, role, now);
  ViewsOps.standingChanged(context, accountId, now);
}

/** Repositories one copy step gives at most: about 13 W each (the row, its path, their indexes, its audit entry). */
const COPY_PAGE = 25;
/** Steps a copy waits for its agent's chain and grant to arrive here before it gives up. */
const COPY_WAITS = 30;
const COPY_WAIT_MS = 60_000;

/**
 * Give an agent another agent made its maker's rows (docs/contributing/access.md: "never more than it has",
 * and what today's agents had by inheritance): at its home (`tenantId` null) a page of its maker's
 * collaborator rows from `after`, then its "all of" row, then one message per other owner's Tenant
 * the maker holds a role at (its home's sources); there (`tenantId`), one call a page.
 */
interface MadeCopyMessage {
  readonly type: "reach/made-copy";
  readonly agentId: number;
  readonly makerId: number;
  readonly tenantId: number | null;
  readonly after: number;
  readonly waits: number;
}

/** What a copy gives at most: its grant's repositories, or every one (null). */
type CopyRepos = readonly number[] | null;

const ROLE_AT: readonly Reach.Role[] = [
  "read",
  "triage",
  "write",
  "maintain",
  "admin",
];
const roleAt = (rank: number): Reach.Role | null =>
  rank <= 0 ? null : (ROLE_AT[Math.min(rank, 5) - 1] ?? null);

/**
 * Who made an agent, a person or an agent: as its home's copy of its tree has it, else, for another
 * owner's, as its rows here carry its path. Undefined where neither says yet.
 */
function makerOf(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
): number | undefined {
  const lineage = AccessSetSql.selectLineage(sql, accountId);
  if (lineage !== undefined) return lineage.chain[0];
  const path = AccessSetSql.heldPaths(sql, repoId, accountId).find(
    (p) => p !== null,
  );
  return path == null ? undefined : AccessSetSql.pathIds(path).at(-2);
}

/** What an agent's own rows give it, a public repository's read left out. */
const HELD = { public: false, direct: true } as const;

/** The role a grant's permissions come to: admin with administration, write with any write, else read. */
function grantRank(grant: Reach.ServedGrant): number {
  if (grant.scopes["administration"] === "write") return 5;
  return Object.values(grant.scopes).includes("write") ? 3 : 1;
}

/**
 * The role an agent of this account's own takes on a repository it just made: admin, as its maker;
 * an organization's own agent, at most what its grant gives (grantCap), as `regranted` holds its
 * rows (today's GRANT_RANK): none where that comes to nothing, as for a grant not yet heard or one
 * unreadable.
 */
function madeRole(
  context: Tenant.Context,
  agentId: number,
): "read" | "write" | "admin" | null {
  if (context.entity.kind !== "Organization") return "admin";
  const row = ReachSql.selectGrant(context.sql, agentId);
  const limits = row === undefined ? undefined : storedGrant(row.limits);
  if (limits === undefined) return null;
  // grantCap comes to 1, 3 or 5, or to 0 or 1 from the base.
  const rank = grantCap(context, limits);
  return rank >= 5 ? "admin" : rank >= 3 ? "write" : rank >= 1 ? "read" : null;
}

/** The most an agent's grant lets its rows give here: an organization's agent with none, what members read. */
function grantCap(
  context: Tenant.Context,
  limits: Reach.ServedGrant | null,
): number {
  if (limits !== null) return grantRank(limits);
  if (context.entity.kind !== "Organization") return ReachSql.rankOf("admin");
  return Math.min(1, ReachSql.rankOf(ReachSql.selectBase(context.sql)));
}

/**
 * On an agent's chain first arriving at its home (account/chain): one an agent made is queued its
 * maker's rows, and an organization's own agent the rows its grant names. A chain arriving again (a
 * reassign) gives nothing more, so the caller says whether it's the `first`.
 */
function chained(
  context: Tenant.Context,
  accountId: number,
  chain: readonly number[] | null,
  first: boolean,
  now: number,
): void {
  const maker = chain?.[0];
  if (!first || maker === undefined || !isAgentId(accountId)) return;
  if (!isAgentId(maker) && context.entity.kind !== "Organization") return;
  const { sql } = context;
  if (
    DirectorySql.selectAccount(sql, accountId)?.ownerId !==
    context.entity.tenantId
  )
    return;
  QueueSql.enqueue(
    sql,
    {
      type: "reach/made-copy",
      agentId: accountId,
      makerId: maker,
      tenantId: null,
      after: 0,
      waits: 0,
    } satisfies MadeCopyMessage,
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/**
 * Give `accountId` one collaborator row here at `role`, with its path, in an act in force; its home's
 * lists told. It's held to the branches and paths its row there already was and the agents above it
 * are, so the limits outlast them; where two of those differ, no one list says both, so it reads.
 * `as`: the row it stands in for, whose giver and time it keeps, so what withdraws that one
 * withdraws this; else it's given now, from its own tree. Answers the role written.
 */
function giveRow(
  context: Tenant.Context,
  repoId: number,
  accountId: number,
  role: Reach.Role,
  path: string,
  now: number,
  as?: { readonly giverRoot: number | null; readonly givenAt: number },
): Reach.Role {
  const { refs, paths, differ } = ReachSql.limitsOver(context.sql, repoId, [
    ...AccessSetSql.pathIds(path).filter(isAgentId),
    accountId,
  ]);
  const held =
    differ && ReachSql.rankOf(role) >= ReachSql.rankOf("write") ? "read" : role;
  const givenAt = as?.givenAt ?? AccessSetSql.timeAfterMarks(context.sql, now);
  ReachSql.putAccess(
    context.sql,
    repoId,
    accountId,
    { role: held, refs, paths },
    givenAt,
    as === undefined ? AccessSetSql.treeRoot(path) : as.giverRoot,
  );
  AccessSetSql.stampAccess(context.sql, repoId, accountId, path, givenAt);
  ViewsOps.grantChanged(context, repoId, accountId, held, now);
  return held;
}

/** The repositories a grant names; null for every one. */
const namedBy = (grant: Reach.AgentGrant | null): CopyRepos =>
  grant === null || grant.repos === "all" ? null : grant.repos;

/**
 * An organization's agent's grant replaced, at its home: its rows here follow what changed.
 *
 * What the one before named and this one doesn't is withdrawn, and any role above what its permissions
 * give is lowered, each reaching the agents below (a mark). A role given beyond the list stays: the list
 * says what its grant gives, never all it has (githost#609). `before` is the last grant that allowed
 * something, where `was` allows nothing, so one narrowed while the agent was revoked narrows its rows
 * too. Where neither can be told, whatever it doesn't name goes.
 *
 * What it allows and `was` didn't is given: a repository newly named, every one, or a higher role where
 * the row still has the one `was` gave. Nothing else, so a grant sent again (a token rotated, an agent
 * started) gives back nothing that was taken or lowered since, and one that follows a grant of nothing
 * or one that didn't read (`was` undefined) gives nothing. A row the one before didn't name, given by hand,
 * is never raised. Never past a repository it's kept out of.
 *
 * A grant of nothing (revoked, retired) leaves the rows: the agent is refused by the grant itself, and
 * has them again when it's restored. No grant at all gives the base role, as a ceiling on nothing else.
 *
 * Reads every row the agent holds here, at each new version, a rotated token's too
 * (docs/contributing/access.md).
 */
function regranted(
  context: Tenant.Context,
  accountId: number,
  was: Reach.AgentGrant | null | undefined,
  is: Reach.AgentGrant | null,
  now: number,
  before?: Reach.AgentGrant | null,
): void {
  const { sql } = context;
  if (context.entity.kind !== "Organization") return;
  if (is !== null && isNoGrant(is)) return;
  const lineage = AccessSetSql.selectLineage(sql, accountId);
  if (lineage?.ownerId !== context.entity.tenantId) return;
  const path = creatorPath(
    lineage.ownerId,
    lineage.chain,
    accountId,
    isAgentId,
  );
  const maker = lineage.chain[0];
  const known = was !== undefined && (was === null || !isNoGrant(was));
  const cap = grantCap(context, is);
  const capWas = known ? grantCap(context, was) : 0;
  /** The role a grant worth `most` gives on `repoId` (null: every one here): at most its maker's. */
  const given = (repoId: number | null, most: number): Reach.Role | null => {
    if (maker === undefined || !isAgentId(maker)) return roleAt(most);
    const held =
      repoId === null
        ? ReachSql.heldAll(sql, maker)
        : ReachSql.rankOn(sql, repoId, maker, HELD);
    return roleAt(Math.min(most, held));
  };
  const names = namedBy(is);
  // One that came to no role at all (none, where the base role is none) had named nothing.
  const namedWas = !known ? null : capWas === 0 ? [] : namedBy(was);
  // What its rows here came from: null, every one; undefined, it can't be told.
  const from = known
    ? namedWas
    : before === undefined
      ? undefined
      : namedBy(before);
  /** Whether the grant before gave the row, or may have (`repoId` null: "all of"). */
  const gave = (repoId: number | null): boolean =>
    from === undefined ||
    from === null ||
    (repoId !== null && from.includes(repoId));
  /** A row's role under the new grant: it moves with the grant while it has the role the old one gave. */
  const follows = (
    held: Reach.Role,
    repoId: number | null,
  ): Reach.Role | null => {
    const rank = ReachSql.rankOf(held);
    const theirs = known && gave(repoId) && held === given(repoId, capWas);
    if (rank > cap) {
      // No grant gives the base role here, and holds back nothing a person set by hand: a row that
      // differs from what the old one gave. Where that isn't known, it's taken as the grant's.
      if (is === null && known && !theirs) return held;
      return roleAt(cap);
    }
    if (!theirs || cap <= capWas) return held;
    const raised = given(repoId, cap);
    return ReachSql.rankOf(raised) > rank ? raised : held;
  };
  /** Its maker's exceptions to "all of" at `role`, every one at once, before it has that itself. */
  const exceptions = (role: Reach.Role): void => {
    if (maker !== undefined && isAgentId(maker))
      while (
        keepExceptions(context, accountId, maker, role, path, now) === COPY_PAGE
      );
  };
  AuditActs.following(context, now, "granted", () => {
    const all = AccessSetSql.selectAgentAll(sql, accountId);
    // Named one by one where it had every one: it keeps the role it has on each, as a row of its own.
    const kept =
      names === null || all === undefined || !gave(null)
        ? []
        : names.flatMap((repoId) => {
            const held = roleAt(ReachSql.rankOn(sql, repoId, accountId, HELD));
            const role = held === null ? null : follows(held, repoId);
            return role === null ? [] : [{ repoId, role }];
          });
    if (names !== null && all !== undefined && gave(null)) {
      AccessSetSql.deleteAgentAll(sql, accountId);
      withdrawBelow(context, 0, path, null, now);
    } else if (all !== undefined) {
      // As live marks leave it: one they withdraw is the cascade's to delete, never given anew here.
      const held = roleAt(ReachSql.heldAll(sql, accountId));
      const role = held === null ? null : follows(held, null);
      if (held !== null && role === null) {
        AccessSetSql.deleteAgentAll(sql, accountId);
        withdrawBelow(context, 0, path, null, now);
      } else if (role !== null && role !== held) {
        if (ReachSql.rankOf(role) > ReachSql.rankOf(held)) exceptions(role);
        AccessSetSql.putAgentAll(
          sql,
          accountId,
          role,
          path,
          now,
          all.giverRoot,
        );
        if (ReachSql.rankOf(role) < ReachSql.rankOf(held))
          withdrawBelow(context, 0, path, role, now);
      }
    } else if (names === null && known && namedWas !== null) {
      const role = given(null, cap);
      if (role !== null) {
        exceptions(role);
        AccessSetSql.putAgentAll(
          sql,
          accountId,
          role,
          path,
          now,
          AccessSetSql.treeRoot(path),
        );
      }
    }
    const rows = ReachSql.heldRows(
      sql,
      accountId,
      0,
      Number.MAX_SAFE_INTEGER,
    ).map((repoId) => ({
      repoId,
      rank: ReachSql.rankOn(sql, repoId, accountId, HELD),
    }));
    for (const { repoId, rank } of rows) {
      const held = roleAt(rank);
      const allowed = names === null || names.includes(repoId) || !gave(repoId);
      // Withdrawn by a live mark: the cascade's to delete.
      if (allowed && held === null) continue;
      const role = allowed && held !== null ? follows(held, repoId) : null;
      if (role !== null && role === held) continue;
      if (role === null) ReachSql.removeAccess(sql, repoId, accountId);
      else
        AccessSetSql.setAccessRole(
          sql,
          repoId,
          accountId,
          role,
          AccessSetSql.timeAfterMarks(sql, now),
        );
      ViewsOps.grantChanged(context, repoId, accountId, role, now);
      if (ReachSql.rankOf(role) < rank)
        withdrawBelow(context, repoId, path, role, now);
    }
    const has = new Set([...rows, ...kept].map((r) => r.repoId));
    const gives = [
      ...kept.filter((k) => !rows.some((r) => r.repoId === k.repoId)),
      ...(known && namedWas !== null && names !== null
        ? names.flatMap((repoId) => {
            if (namedWas.includes(repoId) || has.has(repoId)) return [];
            const role = given(repoId, cap);
            return role === null ? [] : [{ repoId, role }];
          })
        : []),
    ];
    for (const { repoId, role } of gives)
      if (
        ReachSql.repoHere(sql, repoId) &&
        !ReachSql.isShutOut(sql, repoId, accountId)
      )
        giveRow(context, repoId, accountId, role, path, now);
    ViewsOps.standingChanged(context, accountId, now);
  });
}

/**
 * Before `agentId` holds "all of" here at `all`, a page of where its maker holds less, or is held to
 * branches or paths, is given to it too: kept out, or a row of its own. Where it held a role there
 * already, through a lower "all of", it has no less; limits that leave it only reading reach the agents
 * below. How many there were (a full page: there may be more).
 */
function keepExceptions(
  context: Tenant.Context,
  agentId: number,
  makerId: number,
  all: Reach.Role,
  path: string,
  now: number,
): number {
  const { sql } = context;
  const missing = ReachSql.exceptionsMissing(
    sql,
    makerId,
    path,
    agentId,
    ReachSql.rankOf(all),
    COPY_PAGE,
  );
  for (const repoId of missing) {
    const had = ReachSql.rankOn(sql, repoId, agentId, HELD);
    const makers = ReachSql.rankOn(sql, repoId, makerId, HELD);
    const role = roleAt(Math.max(had, Math.min(makers, ReachSql.rankOf(all))));
    if (role === null) ReachSql.shutOut(sql, repoId, agentId);
    else {
      const wrote = giveRow(context, repoId, agentId, role, path, now);
      if (ReachSql.rankOf(wrote) < had)
        withdrawBelow(context, repoId, path, wrote, now, true);
    }
  }
  return missing.length;
}

/**
 * Where a copy goes on from once every collaborator row is copied: on the maker's "all of" row. Past
 * every repository's id.
 */
const COPY_ALL = Number.MAX_SAFE_INTEGER;

/** Give `agentId` a collaborator row at `role`, unless it has one there or is kept out of it. */
function giveNew(
  context: Tenant.Context,
  repoId: number,
  agentId: number,
  role: Reach.Role,
  path: string,
  now: number,
): void {
  const { sql } = context;
  if (
    ReachSql.selectAccess(sql, repoId, agentId) === undefined &&
    !ReachSql.isShutOut(sql, repoId, agentId)
  )
    giveRow(context, repoId, agentId, role, path, now);
}

/**
 * Copy a page of what `makerId` holds here to `agentId` at `path`, from `after`, each at the rank its
 * maker holds now and at most `cap` (its grant's), never over a row the agent holds already nor where
 * it's kept out. With `repos`, the ones it names, however its maker holds them. Without, each of its
 * maker's collaborator rows, then its "all of" row (COPY_ALL). Where to go on from, or null once
 * there's no more.
 */
function copyPage(
  context: Tenant.Context,
  agentId: number,
  makerId: number,
  path: string,
  repos: CopyRepos,
  cap: number,
  after: number,
  now: number,
): number | null {
  const { sql } = context;
  return AuditActs.following(context, now, "made-by-agent", () => {
    if (after === COPY_ALL)
      return copyAll(context, agentId, makerId, path, cap, now);
    const page =
      repos === null
        ? ReachSql.heldRows(sql, makerId, after, COPY_PAGE)
        : [...new Set(repos)]
            .filter((id) => id > after)
            .sort((a, b) => a - b)
            .slice(0, COPY_PAGE);
    for (const repoId of page) {
      const held = ReachSql.rankOn(sql, repoId, makerId, HELD);
      const role = roleAt(Math.min(held, cap));
      if (role !== null) giveNew(context, repoId, agentId, role, path, now);
    }
    if (page.length > 0) ViewsOps.standingChanged(context, agentId, now);
    const last = page.at(-1);
    if (page.length === COPY_PAGE && last !== undefined) return last;
    return repos === null ? COPY_ALL : null;
  });
}

/**
 * In a copy's act: `makerId`'s "all of" row here, given to `agentId` at most at `cap`. Where its maker
 * has less than "all of" gives, so does it: a page of those at a time first, and the last of them (and
 * any made since the copy began) in the act that gives "all of". COPY_ALL while there may be more.
 */
function copyAll(
  context: Tenant.Context,
  agentId: number,
  makerId: number,
  path: string,
  cap: number,
  now: number,
): number | null {
  const { sql } = context;
  const role = roleAt(Math.min(ReachSql.heldAll(sql, makerId), cap));
  if (role === null || AccessSetSql.selectAgentAll(sql, agentId) !== undefined)
    return null;
  const missing = keepExceptions(context, agentId, makerId, role, path, now);
  const more = missing === COPY_PAGE;
  if (!more)
    AccessSetSql.putAgentAll(
      sql,
      agentId,
      role,
      path,
      now,
      AccessSetSql.treeRoot(path),
    );
  ViewsOps.standingChanged(context, agentId, now);
  return more ? COPY_ALL : null;
}

/** The rows an organization's agent's grant names here, written as it's made (≤ MAX_GRANT_REPOS). */
function grantRows(
  context: Tenant.Context,
  m: MadeCopyMessage,
  path: string,
  repos: CopyRepos,
  role: Reach.Role | null,
  now: number,
): void {
  const { sql } = context;
  if (role === null) return;
  AuditActs.following(context, now, "granted", () => {
    if (repos === null) {
      if (AccessSetSql.selectAgentAll(sql, m.agentId) === undefined)
        AccessSetSql.putAgentAll(
          sql,
          m.agentId,
          role,
          path,
          now,
          AccessSetSql.treeRoot(path),
        );
    } else
      for (const repoId of repos)
        if (ReachSql.repoHere(sql, repoId))
          giveNew(context, repoId, m.agentId, role, path, now);
    ViewsOps.standingChanged(context, m.agentId, now);
  });
}

/** `reach/made-copy`: one step of an agent's copy of its maker's rows (MadeCopyMessage). */
async function copyStep(
  context: Tenant.Context,
  m: MadeCopyMessage,
  now: number,
): Promise<void> {
  const { sql } = context;
  const next = (
    after: number,
    tenantId: number | null,
    waits = 0,
    at = now,
  ): void => {
    QueueSql.enqueue(
      sql,
      { ...m, tenantId, after, waits } satisfies MadeCopyMessage,
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
    );
  };
  const lineage = AccessSetSql.selectLineage(sql, m.agentId);
  const grant = ReachSql.selectGrant(sql, m.agentId);
  if (lineage === undefined || grant === undefined) {
    // Its chain or grant hasn't arrived here yet: wait for them, a while.
    if (m.waits < COPY_WAITS)
      next(m.after, m.tenantId, m.waits + 1, now + COPY_WAIT_MS);
    else
      console.error(
        "made-copy: agent " +
          String(m.agentId) +
          "'s chain or grant never arrived",
      );
    return;
  }
  // What it's given follows its grants in turn: one heard early is only a cap (ReachOps.narrowTo).
  const inTurn = ReachSql.selectInTurn(sql, m.agentId);
  const limits =
    inTurn === undefined ? storedGrant(grant.limits) : lastInTurn(inTurn);
  // No grant, or one that names no repositories, copies nothing; a readable one narrows it.
  if (limits === undefined) return;
  const repos: CopyRepos =
    limits === null || limits.repos === "all" ? null : limits.repos;
  const path = creatorPath(
    lineage.ownerId,
    lineage.chain,
    m.agentId,
    isAgentId,
  );
  const cap = grantCap(context, limits);
  if (m.tenantId !== null) {
    const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "made-copy", anonymous: true },
      rid: crypto.randomUUID(),
    });
    // Another owner's Tenant: there "all of" is its maker's there, copied as here.
    const { next: after } = await TenantClient.copyLike(
      { TenantDomain: context.env.TenantDomain, token },
      { tenantId: m.tenantId },
      m.agentId,
      { makerId: m.makerId, path, repos, cap, after: m.after },
    );
    if (after !== null) next(after, m.tenantId);
    return;
  }
  if (!isAgentId(m.makerId)) {
    // An organization's agent a person made: what its grant names is what it was given.
    grantRows(context, m, path, repos, roleAt(cap), now);
    return;
  }
  const after = copyPage(
    context,
    m.agentId,
    m.makerId,
    path,
    repos,
    cap,
    m.after,
    now,
  );
  if (after !== null) {
    next(after, null);
    return;
  }
  for (const tenantId of AccessSetSql.tenantsOf(sql, m.makerId))
    if (tenantId !== context.entity.tenantId) next(0, tenantId);
}

/**
 * `POST /reach/agents/:agentId/like` (repo `made-copy`, from the agent's home): a page of its maker's
 * rows here given to it. Only below its maker: the path it names must run through the maker.
 */
function copyLike(
  context: Tenant.Context,
  agentId: number,
  body: {
    readonly makerId: number;
    readonly path: string;
    readonly repos: CopyRepos;
    readonly cap: number;
    readonly after: number;
  },
  now: number,
): { readonly next: number | null } {
  const segments = AccessSetSql.pathIds(body.path);
  if (
    segments.at(-1) !== agentId ||
    !segments.slice(1, -1).includes(body.makerId)
  )
    throw new Error(
      "made-copy: the path doesn't run from the maker to the agent",
    );
  return {
    next: copyPage(
      context,
      agentId,
      body.makerId,
      body.path,
      body.repos,
      body.cap,
      body.after,
      now,
    ),
  };
}

/** The rows a retired agent had here past the first RETIRED_AT_ONCE, a page a message (retiredStep). */
interface RetiredMessage {
  readonly type: "reach/retired";
  readonly accountId: number;
  readonly at: number;
}

/** Repositories a retiring agent leaves as the news arrives: most have no more, and a delivery stays small. */
const RETIRED_AT_ONCE = 4;

/**
 * An agent retired at its home: its rows here go (docs/contributing/agents.md#the-row-every-list-reads, a deleted agent's rows leave),
 * audited as the retirement: the first few now, the rest queued. It stays retired, so a row that waits
 * gives it nothing. What it made keeps its own rows; they answer to its creator now.
 */
function retired(context: Tenant.Context, accountId: number, at: number): void {
  retirePage(
    context,
    { type: "reach/retired", accountId, at },
    RETIRED_AT_ONCE,
  );
}

/**
 * `reach/retired`: the next page of them. None where its account was recovered since to before it
 * retired (RecoveredOps.startedOver): the rows it has now are its own, and may have been given since.
 */
function retiredStep(context: Tenant.Context, m: RetiredMessage): void {
  const { sql } = context;
  // One whose account has gone from here has no more use for them either.
  if (
    DirectorySql.selectAccount(sql, m.accountId) !== undefined &&
    DirectorySql.selectRetiredAt(sql, m.accountId) === null
  )
    return;
  retirePage(context, m, CASCADE_PAGE);
}

function retirePage(
  context: Tenant.Context,
  m: RetiredMessage,
  limit: number,
): void {
  const { sql } = context;
  AuditActs.following(context, m.at, "agent-retired", () => {
    AccessSetSql.deleteAgentAll(sql, m.accountId);
    if (AccessSetSql.deleteAccessOf(sql, m.accountId, limit) === limit)
      QueueSql.enqueue(sql, m, {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now(),
      });
  });
}

export type {
  LimitedMessage,
  MadeCopyMessage,
  MovedMessage,
  RetiredMessage,
  WithdrawnMessage,
};
export {
  PATHS_PAGE,
  cascadeFrom,
  chained,
  copyLike,
  copyStep,
  fillPathOnUse,
  grantCap,
  grantRank,
  leaving,
  left,
  makerOf,
  limitBelow,
  limited,
  madeRole,
  moveTo,
  moved,
  movedStep,
  pathOf,
  regranted,
  retired,
  retiredStep,
  step,
  withdrawBelow,
  withdrawn,
};
