// Stopping an agent with everyone under it, and starting exactly those again (githost#428).
//
// The top is the agent it's asked of, or a person's own account for all of theirs. It judges who asks
// once (StopOps.standingOf), then walks the tree from its own queue (`stop/step`): STEP_PAGE agents a
// step, one call each, however many there are. Each agent asked is put under the top's stop, beside
// any stop of its own, and names the agents it made in the same transaction: marked, it can't start
// or make another, so none is missed. One that doesn't answer is asked again later, and holds up
// nobody else. What changes at an agent afterwards, such as its session ending, it tells the top from
// its own queue (`stop/told`), so how far a stop has got is one read of one object.
//
// Who may: an agent of the top's owner takes the top's judgment, since whoever stands over an agent
// stands over those of its owner below it. An agent with another owner (a person's own, put under an
// organization's, or the other way about) judges whoever asked for itself (judge), and one they may
// not stop is spared, its own agents still asked.
//
// Interleaving: a step awaits its calls, and a press can land meanwhile. It raises the walk's `rev` and
// asks everyone again, so the step writes nothing under an older one. An agent writes only in one
// transaction after its last await.
import { failureLine } from "@githost/lib/failure-line";
import { isAgentId } from "@githost/directory/read";
import * as Audit from "@githost/lib/audit";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AgentsOps from "../agents/agents-ops.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as CredentialSql from "../credential/credential-sql.ts";
import * as Machine from "../machine/machine.ts";
import * as Ending from "../session/ending.ts";
import * as RepoStandsSql from "../repo-stands/repo-stands-sql.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as SessionSql from "../session/session-sql.ts";
import { signService } from "../sign.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import * as TreeSql from "../tree/tree-sql.ts";
import type * as Stop from "./stop.ts";
import * as StopOps from "./stop-ops.ts";
import * as StopSql from "./stop-sql.ts";
import * as StopWalkClient from "./stop-walk-client.ts";
import * as WalkSql from "./stop-walk-sql.ts";
import * as Walk from "./stop-walk.ts";

/** The purpose of auth's claims between a top and the agents under it. */
const PURPOSE = "stop-tree";

/** What one step may call: its agents, and nothing else. */
const STEP_COST = Walk.STEP_PAGE;

/** A failed call is tried again after this, doubling up to the cap. */
const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 5 * 60_000;
/** Tries to have an agent carry on before it's said that it couldn't: about ten minutes. */
const RESUME_TRIES = 8;
/** A session still ending is looked at again this much later, before the agent carries on. */
const ENDING_MS = 5_000;
/** An agent whose own token was used this recently, with no session, is working outside githost. */
const OUTSIDE_MS = 15 * 60_000;

const retryMs = (attempt: number): number =>
  Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_CAP_MS);

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** Whether a refusal answers the same however often it's asked: a 4xx, but a timeout or a throttle. */
const isFinal = (error: unknown): error is HttpError =>
  error instanceof HttpError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408 &&
  error.status !== 429;

// ---- At the top

/**
 * Who the caller is to the top: for an agent, as for its own stop; for a person's account, the person
 * themself alone, on a full credential.
 */
async function requireOver(
  access: Account.ContextAccess,
): Promise<Stop.Standing> {
  const { entity } = access.context;
  if (entity.type === "Bot") return await StopOps.standingOf(access);
  const principal = AccountOps.principalOf(access);
  if (
    entity.type !== "User" ||
    principal === undefined ||
    !AccountOps.isSelf(access)
  )
    throw notFound();
  AccountOps.requireFullCredential(access);
  return { id: principal.id, login: principal.login, rank: "person" };
}

/** The act a press begins: what every agent it reaches writes is part of it. */
function causeOf(
  access: Account.ContextAccess,
  admin: boolean,
  why?: string,
): Audit.Cause {
  const { caller, admitted } = access;
  const cause = Audit.causeOf(
    caller.kind === "claims" ? caller.opened.claims : undefined,
    admin,
  );
  const reason = admitted.reason ?? why;
  return admin && reason !== undefined && reason !== ""
    ? { ...cause, reason }
    : cause;
}

/** Run a press's change at the top, in one transaction under its act. */
function pressed(
  access: Account.ContextAccess,
  cause: Audit.Cause,
  now: number,
  change: () => void,
): void {
  AuditActs.act(
    access.context,
    {
      actor: AuditActs.actorOf(access),
      now,
      admin: cause.admin,
      act: cause.act,
      reason: cause.reason,
    },
    change,
  );
}

/** Queue the next step for when the next agent is due; nothing when none waits. In a transaction. */
function queueStep(context: Account.Context, failing?: true | "still"): void {
  const at = WalkSql.nextDue(context.sql, context.entity.accountId);
  if (at === undefined) return;
  QueueSql.ensure(
    context.sql,
    { type: "stop/step" },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: at, failing },
  );
}

/**
 * PUT /stop/tree: stop this agent and everyone under it, or everyone a person's account made. The top
 * is stopped before this answers, and its home hears (1); the rest follow from the queue. Pressed
 * again, everyone is asked again, those who joined since among them, and one started separately since
 * is stopped again. A stop by someone who outranks the caller stands as it is.
 *
 * An agent's own stop that the caller could lift is taken into this one, so starting them again brings
 * the top back too.
 */
async function stopAll(
  access: Account.ContextAccess,
  why: string,
  now: number,
): Promise<Walk.View> {
  const by = await requireOver(access);
  const { context } = access;
  const { sql, entity } = context;
  if (entity.revokedAt !== null || entity.retiredAt !== null)
    throw new HttpError({
      status: 422,
      type: "revoked",
      message:
        entity.type === "Bot"
          ? "This agent is revoked or retired, so there's nothing to stop"
          : "This account is revoked",
    });
  const { accountId } = entity;
  const cause = causeOf(access, by.admin === true, why);
  const mark: Stop.Mark = { at: now, by, why };
  pressed(access, cause, now, () => {
    const held = WalkSql.select(sql, accountId);
    if (
      held?.going === "stop" &&
      StopOps.compare(context, by, held.mark.by) < 0
    )
      return;
    if (held?.going === "start" && !isGoing(context))
      WalkSql.clear(sql, accountId);
    WalkSql.press(
      sql,
      accountId,
      { going: "stop", mark, asked: by, cause },
      now,
    );
    if (entity.type === "Bot") {
      WalkSql.add(sql, accountId, [accountId], now);
      const own = StopOps.ownOf(context);
      const taken =
        own !== undefined && StopOps.compare(context, by, own.by) >= 0;
      if (taken) StopOps.lift(context, "");
      const stopped = putUnder(
        context,
        { id: accountId, login: entity.login },
        mark,
        now,
      );
      if (stopped || taken) AgentsOps.bumpVersion(context, now);
      WalkSql.answered(
        sql,
        accountId,
        accountId,
        standsOf(context, accountId),
        null,
      );
    }
    WalkSql.addChildren(sql, accountId, now);
    queueStep(context);
  });
  if (entity.type === "Bot") await StreamOps.deliverNow(context, access.rid);
  return viewOf(context, "open", 0);
}

/**
 * DELETE /stop/tree: start again those the stop reached, and no one else. Who may is judged now, as
 * for lifting any stop (StopOps.requireMayLift). The top is started before this answers, and its home
 * hears (1); the rest follow from the queue, makers before those they made. 404 when there's no such
 * stop from here; asked again while they're starting, it changes nothing.
 */
async function startAll(
  access: Account.ContextAccess,
  now: number,
): Promise<Walk.View> {
  const by = await requireOver(access);
  const { context } = access;
  const { sql, entity } = context;
  const { accountId } = entity;
  const cause = causeOf(access, by.admin === true);
  pressed(access, cause, now, () => {
    const held = WalkSql.select(sql, accountId);
    if (held === undefined)
      throw new HttpError({
        status: 404,
        type: "not-stopped",
        message: "Nobody has stopped this one with everyone under it",
      });
    if (held.going === "start") return;
    StopOps.requireMayLift(context, by, held.mark);
    WalkSql.press(
      sql,
      accountId,
      { going: "start", mark: held.mark, asked: by, cause },
      now,
    );
    if (entity.type === "Bot") {
      if (takeOff(context, accountId, now)) AgentsOps.bumpVersion(context, now);
      WalkSql.answered(
        sql,
        accountId,
        accountId,
        standsOf(context, accountId),
        null,
      );
    }
    queueStep(context);
  });
  if (entity.type === "Bot") await StreamOps.deliverNow(context, access.rid);
  return viewOf(context, "open", 0);
}

/** Is the walk still asking, or is a session it ended still ending? */
function isGoing(context: Account.Context): boolean {
  const { waiting, stopping } = WalkSql.counts(
    context.sql,
    context.entity.accountId,
  );
  return waiting > 0 || stopping > 0;
}

/** GET /stop/tree: how the stop stands, to whoever may make one. 404 when there's none. */
async function view(
  access: Account.ContextAccess,
  which: Walk.Which,
  after: number,
): Promise<Walk.View> {
  await requireOver(access);
  return viewOf(access.context, which, after);
}

function viewOf(
  context: Account.Context,
  which: Walk.Which,
  after: number,
): Walk.View {
  const { sql, entity } = context;
  const walk = WalkSql.select(sql, entity.accountId);
  if (walk === undefined) throw notFound();
  const counts = WalkSql.counts(sql, entity.accountId);
  const agents = WalkSql.page(
    sql,
    entity.accountId,
    which,
    after,
    Walk.VIEW_PAGE + 1,
  );
  const shown = agents.slice(0, Walk.VIEW_PAGE);
  return {
    going: walk.going,
    at: walk.mark.at,
    by: walk.mark.by.login,
    why: walk.mark.why,
    started:
      walk.going === "start"
        ? { by: walk.asked.login, at: walk.askedAt }
        : null,
    done: counts.waiting === 0 && counts.stopping === 0,
    counts,
    agents: shown,
    next: agents.length > Walk.VIEW_PAGE ? (shown.at(-1)?.seq ?? null) : null,
  };
}

/** The claim a top or an agent under it calls the other with, acting for itself. */
async function claimOf(context: Account.Context, rid: string): Promise<string> {
  return await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: PURPOSE,
    aud: ["auth"],
    acting: { for: context.entity.accountId },
    rid,
  });
}

/**
 * The stop/step message (must not be lost; never throws): ask the agents that are due, at most
 * STEP_PAGE, to be stopped or started again, and queue the next step while any wait. One that isn't
 * there, or has moved out from under this one before it was stopped, is let go of.
 */
async function step(context: Account.Context): Promise<void> {
  const { sql, entity, env } = context;
  const { accountId } = entity;
  const walk = WalkSql.select(sql, accountId);
  if (walk === undefined) return;
  let failed = false;
  const due = WalkSql.due(sql, accountId, Date.now(), Walk.STEP_PAGE);
  if (due.length > 0) {
    const access = {
      AccountDomain: env.AccountDomain,
      token: await claimOf(context, crypto.randomUUID()),
    };
    const root: Walk.Root = {
      id: accountId,
      login: entity.login,
      ownerId: entity.type === "Bot" ? entity.ownerId : accountId,
    };
    const { asked, cause, mark } = walk;
    const asks = await Promise.allSettled(
      due.map(async (m): Promise<Walk.Reached> => {
        const ref = { accountId: m.memberId };
        return walk.going === "stop"
          ? await StopWalkClient.reach(access, ref, {
              root,
              mark,
              asked,
              after: m.after,
              cause,
            })
          : {
              stands: await StopWalkClient.lift(access, ref, {
                root,
                asked,
                cause,
              }),
              made: [],
              next: null,
            };
      }),
    );
    const now = Date.now();
    context.storage.transactionSync(() => {
      // Pressed meanwhile: everyone is asked again, the way it goes now.
      if (WalkSql.select(sql, accountId)?.rev !== walk.rev) return;
      for (const [i, m] of due.entries()) {
        const ask = asks[i];
        if (ask === undefined) continue;
        if (ask.status === "fulfilled") {
          const { stands, made, next } = ask.value;
          WalkSql.answered(
            sql,
            accountId,
            m.memberId,
            stands,
            next === null ? null : { after: next, at: now },
          );
          WalkSql.add(sql, accountId, made, now);
        } else if (isFinal(ask.reason))
          WalkSql.drop(sql, accountId, m.memberId);
        else {
          console.error(
            failureLine(`stop/step: ${String(m.memberId)}`, ask.reason),
          );
          failed = true;
          WalkSql.failed(
            sql,
            accountId,
            m.memberId,
            ask.reason instanceof HttpError
              ? ask.reason.message
              : "It didn't answer",
            now + retryMs(m.attempt),
          );
        }
      }
    });
  }
  context.storage.transactionSync(() => {
    // One that didn't answer is come back to, so the walk is failing until it's through.
    queueStep(context, failed ? true : "still");
  });
}

/** POST /stop/told: an agent under this one says how it stands now, or names one it made since. */
function hear(access: Account.ContextAccess, body: Walk.ToldBody): void {
  const { context } = access;
  const { sql, entity } = context;
  const from = requireActing(access);
  context.storage.transactionSync(() => {
    if (body.kind === "stands")
      WalkSql.told(sql, entity.accountId, from, body.stands);
    else joined(context, body, Date.now());
  });
}

/**
 * An agent was made, or moved, under one this stop holds: it's asked too while the stop is still going
 * through. One whose making was under way when its maker was stopped is asked whenever it's there,
 * since a stopped agent makes none. In a transaction.
 */
function joined(
  context: Account.Context,
  child: { readonly childId: number; readonly arrived: boolean },
  now: number,
): void {
  const { sql, entity } = context;
  const walk = WalkSql.select(sql, entity.accountId);
  if (walk?.going !== "stop") return;
  if (child.arrived && !isGoing(context)) return;
  WalkSql.add(sql, entity.accountId, [child.childId], now, true);
  queueStep(context);
}

// ---- At each agent

/** The account auth's claim for this walk acts for: 403 for any other claim. */
function requireActing(access: Account.ContextAccess): number {
  const { caller } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.iss !== "auth" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.purpose !== PURPOSE ||
    caller.opened.claims.acting.kind !== "for"
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only auth stops an agent with those around it",
    });
  return caller.opened.claims.acting.id;
}

/**
 * What whoever pressed is to this agent. Of the top's owner, what they are to the top; of another's,
 * what this agent finds them to be itself (StopOps.standingsOf, at most 1 call), or null when they
 * couldn't stop it by hand. A site administrator may stop anyone's.
 */
async function judge(
  access: Account.ContextAccess,
  root: Walk.Root,
  asked: Stop.Standing,
): Promise<Stop.Standing | null> {
  const { entity } = access.context;
  if (entity.type !== "Bot") throw notFound();
  if (entity.ownerId === root.ownerId || asked.admin === true) return asked;
  const [found] = await StopOps.standingsOf(access, [
    {
      id: asked.id,
      login: asked.login,
      kind: isAgentId(asked.id) ? "agent" : "user",
    },
  ]);
  return found ?? null;
}

/**
 * Put this agent under the stop from `root`, its session ending with its work pushed. True when
 * anything changed. In a transaction, under an act.
 */
function putUnder(
  context: Account.Context,
  root: Stop.Root,
  mark: Stop.Mark,
  now: number,
): boolean {
  const { sql, entity } = context;
  const open = SessionSql.selectOpen(sql, entity.accountId);
  const onOwn = open !== undefined && Machine.onMachine(open.runner);
  const working =
    open !== undefined &&
    !onOwn &&
    (open.state === "running" || open.state === "starting");
  // Its repository's deletion ended it before this stop did, or kept it from going on: whichever of the two lifts last
  // brings it back (githost#628).
  const waiting = open ?? SessionSql.selectNewest(sql, entity.accountId);
  const resume =
    working ||
    (waiting !== undefined && RepoStandsSql.waitsForRepo(sql, waiting.id))
      ? (waiting?.id ?? null)
      : null;
  const { id, login, rank } = mark.by;
  const put = StopOps.putTree(context, {
    ...mark,
    by: { id, login, rank },
    root: { id: root.id, login: root.login },
    resume,
    outside:
      onOwn ||
      (open === undefined &&
        CredentialSql.usedSince(sql, entity.accountId, now - OUTSIDE_MS)),
  });
  const stopping = open !== undefined && open.state !== "stopping";
  if (stopping) SessionOps.stopEnded(context, mark.by, now);
  return put || stopping;
}

/**
 * POST /stop/tree, at an agent under `root`: it's stopped, and names a page of the agents it made.
 * Only while the root is above it, or its stop is on it already: one that has moved away is 404. Its
 * home hears before this answers (1), and its runner from its own queue. Asked again, it changes
 * nothing but names the next page. A retired or revoked one is 404: the agents it made have moved up,
 * or are revoked too.
 */
async function reach(
  access: Account.ContextAccess,
  body: Walk.ReachBody,
  now: number,
): Promise<Walk.Reached> {
  const { context } = access;
  const { sql, entity } = context;
  const { root, mark, asked, after, cause } = body;
  if (requireActing(access) !== root.id) throw notFound();
  const by = await judge(access, root, asked);
  const { changed, reached } = AuditActs.following(
    context,
    now,
    "stopped-above",
    (): { readonly changed: boolean; readonly reached: Walk.Reached } => {
      if (entity.revokedAt !== null || entity.retiredAt !== null)
        throw notFound();
      const chain = AgentsSql.selectTree(sql, entity.accountId)?.chain ?? [];
      if (
        !chain.includes(root.id) &&
        StopOps.treeOf(context, root.id) === undefined
      )
        throw notFound();
      const changed =
        by !== null && putUnder(context, root, { ...mark, by }, now);
      if (changed) AgentsOps.bumpVersion(context, now);
      const made = TreeSql.pageChildren(sql, after, Walk.MADE_PAGE);
      const reached = {
        stands: standsOf(context, root.id, by === null),
        made,
        next: made.length === Walk.MADE_PAGE ? (made.at(-1) ?? null) : null,
      };
      return { changed, reached };
    },
    cause,
  );
  // A failure stays queued, and holds the agent to nothing at all until its home has it.
  if (changed) await StreamOps.deliverNow(context, access.rid);
  return reached;
}

/**
 * Take the stop from `rootId` off this agent, and have it carry on if it was working and nothing else
 * stops it. True when it was under it. In a transaction, under an act.
 */
function takeOff(
  context: Account.Context,
  rootId: number,
  now: number,
): boolean {
  const off = StopOps.liftTree(context, rootId);
  if (off === undefined) return false;
  // Whether or not it carries on: what a message to it waits for has changed.
  SessionOps.restop(context);
  if (StopOps.markOf(context) === undefined)
    QueueSql.enqueue(
      context.sql,
      { type: "stop/resume", root: rootId, session: off.resume, attempt: 0 },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
    );
  return true;
}

/**
 * POST /stop/tree/lift, at an agent the stop from `root` reached: it's taken off, wherever the agent
 * has moved since. Its home hears before this answers (1). One started by itself since has nothing to
 * take off. Another owner's is spared where whoever pressed may not start it (StopOps.requireMayLift).
 */
async function lift(
  access: Account.ContextAccess,
  body: Walk.LiftBody,
  now: number,
): Promise<Walk.Stands> {
  const { context } = access;
  const { root, asked, cause } = body;
  if (requireActing(access) !== root.id) throw notFound();
  const by = await judge(access, root, asked);
  const { lifted, stands } = AuditActs.following(
    context,
    now,
    "started-above",
    (): { readonly lifted: boolean; readonly stands: Walk.Stands } => {
      const held = StopOps.treeOf(context, root.id);
      const may =
        held === undefined ||
        (by !== null && StopOps.compare(context, by, held.by) >= 0);
      const lifted =
        may &&
        context.entity.retiredAt === null &&
        takeOff(context, root.id, now);
      if (lifted) AgentsOps.bumpVersion(context, now);
      return { lifted, stands: standsOf(context, root.id, !may) };
    },
    cause,
  );
  if (lifted) await StreamOps.deliverNow(context, access.rid);
  return stands;
}

/** How this agent stands under the stop from `rootId`. */
function standsOf(
  context: Account.Context,
  rootId: number,
  spared = false,
  refused: string | null = null,
): Walk.Stands {
  const { sql, entity } = context;
  // Whoever pressed has no standing here: its name, which its profile shows anyone, and nothing more.
  if (spared)
    return {
      login: entity.login,
      state: "spared",
      ending: null,
      working: false,
      outside: false,
      own: null,
      refused: null,
    };
  const under = StopOps.treeOf(context, rootId);
  const own = StopOps.ownOf(context);
  const open = SessionSql.selectOpen(sql, entity.accountId);
  const ending = open?.state === "stopping" ? open : undefined;
  return {
    login: entity.login,
    // Started again by this top, it's still stopped while a stop of its own, or another's, holds.
    state:
      under === undefined
        ? StopOps.markOf(context) === undefined
          ? "started"
          : "stopped"
        : ending === undefined
          ? "stopped"
          : "stopping",
    ending:
      ending === undefined
        ? null
        : { since: ending.since, place: ending.place ?? "computer" },
    working: under !== undefined && under.resume !== null,
    outside: under?.outside ?? false,
    own: own === undefined ? null : { by: own.by.login, at: own.at },
    refused,
  };
}

/** What a step of an agent's own needs to try again: the tries that failed before it. */
interface Told {
  readonly root: number;
  /** An agent it made, or that moved here: named rather than how it stands. */
  readonly child?:
    | { readonly id: number; readonly arrived: boolean }
    | undefined;
  readonly refused?: string | undefined;
  readonly attempt?: number | undefined;
}

/**
 * The stop/told message (must not be lost; never throws): tell the top how this agent stands as this
 * runs, or of an agent it made (1). Tried again with backoff until it answers, or refuses for good.
 */
async function tell(context: Account.Context, message: Told): Promise<void> {
  const { root, child, refused, attempt = 0 } = message;
  const { sql, entity } = context;
  // The top itself: its own row, here (a session of its own ending after the press).
  if (root === entity.accountId) {
    if (child === undefined)
      context.storage.transactionSync(() => {
        WalkSql.told(
          sql,
          root,
          root,
          standsOf(context, root, false, refused ?? null),
        );
      });
    return;
  }
  try {
    await StopWalkClient.told(
      {
        AccountDomain: context.env.AccountDomain,
        token: await claimOf(context, crypto.randomUUID()),
      },
      { accountId: root },
      child === undefined
        ? {
            kind: "stands",
            stands: standsOf(context, root, false, refused ?? null),
          }
        : { kind: "made", childId: child.id, arrived: child.arrived },
    );
  } catch (error) {
    if (isFinal(error)) return;
    console.error(
      failureLine(`stop/told: ${String(context.entity.accountId)}`, error),
    );
    context.storage.transactionSync(() => {
      QueueSql.enqueue(
        context.sql,
        { type: "stop/told", ...message, attempt: attempt + 1 },
        {
          priority: Queue.PRIORITY_BACKGROUND,
          scheduled: Date.now() + retryMs(attempt),
          failing: true,
        },
      );
    });
  }
}

/** An agent was made or moved under this one: each top whose stop this one is under hears. In a transaction. */
function childJoined(
  context: Account.Context,
  childId: number,
  arrived: boolean,
  now: number,
): void {
  const { sql, entity } = context;
  // A person's own: one that moved to them while theirs were being stopped.
  if (entity.type === "User") {
    if (arrived) joined(context, { childId, arrived }, now);
    return;
  }
  if (entity.type !== "Bot") return;
  for (const { root } of StopSql.selectTrees(sql, entity.accountId))
    if (root.id === entity.accountId)
      joined(context, { childId, arrived }, now);
    else
      QueueSql.enqueue(
        sql,
        { type: "stop/told", root: root.id, child: { id: childId, arrived } },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
}

/**
 * The stop/resume message (must not be lost; never throws), once this agent is started again: the
 * session its stop ended goes on, on the standing of whoever started it (SessionOps.goOnWith), or,
 * when it wasn't working, its Inbox judges what came while it was stopped. One that can't is said to
 * the top, with why.
 */
async function resume(
  context: Account.Context,
  message: {
    readonly root: number;
    readonly session: string | null;
    readonly attempt: number;
  },
): Promise<void> {
  const { root, session, attempt } = message;
  const again = (inMs: number, tries: number): void => {
    context.storage.transactionSync(() => {
      QueueSql.enqueue(
        context.sql,
        { type: "stop/resume", root, session, attempt: tries },
        {
          priority: Queue.PRIORITY_BACKGROUND,
          scheduled: Date.now() + inMs,
        },
      );
    });
  };
  const refuse = async (refused: string): Promise<void> => {
    if (root !== context.entity.accountId) {
      await tell(context, { root, refused });
      return;
    }
    context.storage.transactionSync(() => {
      WalkSql.told(
        context.sql,
        root,
        root,
        standsOf(context, root, false, refused),
      );
    });
  };
  try {
    const went = await SessionOps.goOnAfterStop(context, session, Date.now());
    if (went === "ending") again(ENDING_MS, attempt);
    else if (went !== undefined) await refuse(went.refused);
  } catch (error) {
    console.error(
      failureLine(`stop/resume: ${String(context.entity.accountId)}`, error),
    );
    if (attempt < RESUME_TRIES) again(retryMs(attempt), attempt + 1);
    else if (session !== null) await refuse("githost couldn't start it");
  }
}

// ---- The bodies

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

function parseStanding(value: unknown): Stop.Standing {
  const v = AccountOps.isRecord(value) ? value : {};
  const { id, login, rank, admin } = v;
  if (
    !isId(id) ||
    typeof login !== "string" ||
    (rank !== "agent" && rank !== "person" && rank !== "owner")
  )
    throw invalid("asked: {id, login, rank}");
  return { id, login, rank, ...(admin === true ? { admin } : {}) };
}

function parseRoot(value: unknown): Walk.Root {
  const v = AccountOps.isRecord(value) ? value : {};
  const { id, login, ownerId } = v;
  if (!isId(id) || typeof login !== "string" || !isId(ownerId))
    throw invalid("root: {id, login, ownerId}");
  return { id, login, ownerId };
}

function parseReach(body: unknown): Walk.ReachBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { mark, after } = body;
  const m = AccountOps.isRecord(mark) ? mark : {};
  if (typeof m["at"] !== "number" || typeof m["why"] !== "string")
    throw invalid("mark: {at, by, why}");
  if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0)
    throw invalid("after: an account id, or 0");
  return {
    root: parseRoot(body["root"]),
    mark: { at: m["at"], by: parseStanding(m["by"]), why: m["why"] },
    asked: parseStanding(body["asked"]),
    after,
    cause: Audit.parseCause(body["cause"]),
  };
}

function parseLift(body: unknown): Walk.LiftBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  return {
    root: parseRoot(body["root"]),
    asked: parseStanding(body["asked"]),
    cause: Audit.parseCause(body["cause"]),
  };
}

const STATES: ReadonlySet<unknown> = new Set<Walk.State>([
  "stopping",
  "stopped",
  "started",
  "spared",
]);

const isState = (v: unknown): v is Walk.State => STATES.has(v);

function parseStands(value: unknown): Walk.Stands {
  const v = AccountOps.isRecord(value) ? value : {};
  const { login, state, working, outside, refused } = v;
  const ending = AccountOps.isRecord(v["ending"]) ? v["ending"] : null;
  const own = AccountOps.isRecord(v["own"]) ? v["own"] : null;
  if (typeof login !== "string" || !isState(state))
    throw invalid("stands: {login, state, …}");
  return {
    login,
    state,
    ending:
      ending === null
        ? null
        : {
            since: Number(ending["since"]),
            place: Ending.isPlace(ending["place"])
              ? ending["place"]
              : "computer",
          },
    working: working === true,
    outside: outside === true,
    own: own === null ? null : { by: String(own["by"]), at: Number(own["at"]) },
    refused: typeof refused === "string" ? refused : null,
  };
}

function parseTold(body: unknown): Walk.ToldBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  if (body["kind"] === "stands")
    return { kind: "stands", stands: parseStands(body["stands"]) };
  const { childId } = body;
  if (body["kind"] !== "made" || !isId(childId))
    throw invalid('kind: "stands" or "made"');
  return { kind: "made", childId, arrived: body["arrived"] === true };
}

export type { Told };
export {
  childJoined,
  hear,
  lift,
  parseLift,
  parseReach,
  parseTold,
  reach,
  resume,
  startAll,
  step,
  STEP_COST,
  stopAll,
  tell,
  view,
};
