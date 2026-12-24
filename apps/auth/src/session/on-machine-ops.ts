// A session on a person's own machine (githost's plugin, no runner): its begin, its going back to a window the agent
// had left, and its end. No runner holds it, so what a runner would say of such a session, its plugin says, and nobody
// but githost ends it (endMachineSession). Its rows are the session aspect's, and what every session shares is in
// session-ops.ts.
import type * as Ending from "./ending.ts";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as BudgetSpendOps from "../budget/budget-spend-ops.ts";
import * as TranscriptOps from "../transcript/transcript-ops.ts";
import * as Machine from "../machine/machine.ts";
import * as MachineOps from "../machine/machine-ops.ts";
import * as MachineSql from "../machine/machine-sql.ts";
import type * as Session from "./session.ts";
import * as WaitingStartQueue from "../waiting-start/waiting-start-queue.ts";
import * as SessionSql from "./session-sql.ts";
import * as SessionOps from "./session-ops.ts";

/**
 * Asleep on a person's own machine: its window went quiet, which may be its plugin gone or only a
 * window between turns, still taking deliveries. One rule reads it (githost#725): windows settle among
 * themselves, and nothing nobody pressed for takes one over. So another window of the agent's at work
 * (a person's start, or a left window's `come_back`) takes over from it, and its own person typing there
 * takes it back (#315); a goal set or an assignment leaves it be and is heard there.
 */
const asleepOnMachine = (session: Session.Val): boolean =>
  session.state === "asleep" && Machine.onMachine(session.runner);

/** Why a session on a machine ended there by itself: its conversation was over. */
const ENDED_THERE = "ended on its machine";

/**
 * Why a session on a machine ended for another window's (githost#315): the agent went on there. Its
 * conversation may still be working, and a person's prompt there brings the same session back.
 */
const MOVED_THERE = "moved to another window";

/**
 * Why a run on a person's machine ended, where somebody pressed End session: they wanted it over, so its
 * window doesn't begin it again by itself (backOnMachine). A stopped agent's isn't this: starting it
 * again is the word that it may. Sessions are stored with these words and a rule reads them, so they stay
 * as they are: reworded, a session already ended would begin again. ending.ts
 * reads the cause from "stopped" at their start, too.
 */
const ENDED_BY_HAND = "stopped; its session was ended on githost";

/** A session left asleep on a machine is there again. Call it in a transaction. */
function wokenOnMachine(
  context: Account.Context,
  ref: Session.Ref,
  now: number,
): void {
  SessionSql.move(context.sql, ref, "running", now, {});
}

/**
 * End a session on a machine here, as its runner would have: nobody else can. Nothing when it has
 * ended already. Call it in a transaction.
 */
function endMachineSession(
  context: Account.Context,
  session: Session.Val,
  why: string,
  now: number,
  cause: Ending.Cause,
): void {
  if (
    SessionSql.move(context.sql, session, "ended", now, { why, cause }) ===
    undefined
  )
    return;
  SessionOps.recompact(context);
  TranscriptOps.sessionEnded(context, session.id, now);
  SessionOps.endSeals(context, now);
}

/**
 * POST /session/machine: the agent itself, from githost's plugin, as a Claude Code session starts on
 * a person's own machine with no runner, or as its person types in a window the agent had left. Its
 * run (docs/contributing/runners.md): started by hand by the agent's person, on that machine,
 * idempotent there on Claude Code's session id, so a resumed conversation is the same run, woken if it
 * was asleep. The agent works in one window at a time (githost#315): another conversation's run ends
 * the live one as moved, and a conversation whose own run was moved so takes that run back, as it was,
 * unless its transcript was deleted, closed or let go, when it begins anew. A stop still wins: a
 * stopped, suspended or spent agent is refused here as any start is. A live session on a runner
 * refuses (409 busy): that one's runner holds it. The answer says whether its transcript may go up now
 * (the person's answer for the machine, asked of them each time, at most 2 calls), and the generation
 * at which the run became live, which its window's takes carry so the Inbox hands nothing to a window
 * left behind. A begin that starts anew writes 21 rows with every session kept (session.test.ts measures it against the route's declaration); a repeat writes nothing unless something moved.
 */
async function beginOnMachine(
  access: Account.ContextAccess,
  body: Machine.BeginBody,
  now: number,
): Promise<Machine.Begun> {
  const begun = await beginOrLeave(access, body, now, false);
  if (begun === undefined) throw SessionOps.busy();
  return begun;
}

/**
 * POST /session/machine/back: the agent itself, from githost's plugin, at a turn's end in a window it
 * was moved from (githost#725). Its run there begins again, as beginOnMachine begins it, only where
 * nothing else holds the agent: no session is live, or the live one is asleep on a machine with its
 * plugin gone, which any start takes over. Another window still heard, or a runner's session, running
 * or asleep, keeps it where it is: answered `{back: false}`, with nothing written or asked. A window
 * the agent has left asks once a turn, so that answer costs a read of the live session and the budget.
 * Nor does it begin again where somebody ended this window's own session on githost (githost#818): it's
 * left until its person types there, which begins it as a start does. They may have typed already: the
 * window hears that it was ended only as that turn ends, so what they typed since the end counts here.
 */
async function backOnMachine(
  access: Account.ContextAccess,
  body: Machine.BackBody,
  now: number,
): Promise<Machine.Back> {
  const { context } = access;
  const ended = SessionSql.selectNewestEndedAs(
    context.sql,
    context.entity.accountId,
    body.nativeId,
    Machine.runnerOf(body.machine.id),
    ENDED_BY_HAND,
  );
  const typedSince =
    body.typedAgo !== null && now - body.typedAgo > (ended?.endedAt ?? now);
  const over = typedSince ? undefined : ended;
  const begun =
    over === undefined || !AccountOps.isSelf(access)
      ? await beginOrLeave(access, body, now, true)
      : undefined;
  if (begun !== undefined) return { back: true, ...begun };
  // What holds it, so the window can say where (read again: the begin's own read is inside it).
  const live = SessionSql.selectLive(context.sql, context.entity.accountId);
  return {
    back: false,
    held: {
      place: live?.place ?? null,
      state: live?.state ?? "ended",
      since: live?.since ?? now,
    },
    endedBy: over?.endedBy ?? null,
  };
}

/** Whether another session holds the agent, so a window it left stays left (backOnMachine). */
const holdsElsewhere = (
  live: Session.Val | undefined,
  same: (s: Session.Val) => boolean,
): boolean => live !== undefined && !same(live) && !asleepOnMachine(live);

/** beginOnMachine's work; with `ifFree`, undefined where another session holds the agent. */
async function beginOrLeave(
  access: Account.ContextAccess,
  body: Machine.BeginBody,
  now: number,
  ifFree: boolean,
): Promise<Machine.Begun | undefined> {
  const { context } = access;
  if (context.entity.type !== "Bot" || !AccountOps.isSelf(access))
    throw SessionOps.forbidden(
      "Only the agent itself starts its session on a machine",
    );
  const budget = await BudgetSpendOps.standing(context, access.rid);
  const asked = SessionOps.requireRunnable(context, budget);
  const runner = Machine.runnerOf(body.machine.id);
  // The same run is the same conversation on the same machine: its copy on another one is another
  // run, as that machine has an answer of its own.
  const same = (s: Session.Val): boolean =>
    s.nativeId === body.nativeId && s.runner === runner;
  const open = SessionSql.selectLive(context.sql, asked.accountId);
  // Held elsewhere: nobody is asked about this machine, and nothing is written.
  if (ifFree && holdsElsewhere(open, same)) return undefined;
  const ownBefore =
    open !== undefined && same(open)
      ? open
      : SessionSql.selectNewestEndedAs(
          context.sql,
          asked.accountId,
          body.nativeId,
          runner,
          MOVED_THERE,
        );
  // Resumed, it's still asked of whoever it was: what's in it came off their machine, whichever
  // token the agent holds now.
  const askedId =
    (ownBefore === undefined
      ? undefined
      : MachineSql.selectSessionMachine(
          context.sql,
          asked.accountId,
          ownBefore.id,
        )?.askedId) ?? MachineOps.askedOf(access, asked);
  const {
    answer: transcripts,
    earlier,
    pictures,
    subagents,
    yes,
    called = null,
  } = await MachineOps.askPerson(access, asked, askedId, body.machine);
  // After the await: what the record holds now decides.
  const agent = SessionOps.requireRunnable(context, budget);
  const { sql } = context;
  const accountId = agent.accountId;
  const begun = context.storage.transactionSync(() => {
    const live = SessionSql.selectLive(sql, accountId);
    // What the record holds now decides: one may have begun elsewhere while the person was asked.
    if (ifFree && holdsElsewhere(live, same)) return undefined;
    if (live !== undefined && !Machine.onMachine(live.runner))
      throw SessionOps.busy();
    const keep = (session: string): void => {
      MachineSql.upsertSessionMachine(
        sql,
        accountId,
        {
          session,
          machineId: body.machine.id,
          name: body.machine.name,
          called,
          transcripts,
          askedId,
        },
        subagents,
      );
    };
    if (live !== undefined && same(live)) {
      if (live.state === "asleep") wokenOnMachine(context, live, now);
      keep(live.id);
      SessionOps.recompact(context);
      // One live since before generations were kept has none: it's given one.
      const gen = MachineSql.selectLive(sql, accountId, live.id);
      return {
        session: live.id,
        again: true,
        live: gen > 0 ? gen : MachineSql.makeLive(sql, accountId, live.id, now),
      };
    }
    // The agent goes on in this window: wherever it was, it was in another.
    if (live !== undefined)
      endMachineSession(context, live, MOVED_THERE, now, "moved");
    // At work now, by its person's own hand: nothing waits to start it.
    WaitingStartQueue.end(context, null, Date.now());
    const back = SessionSql.selectNewestEndedAs(
      sql,
      accountId,
      body.nativeId,
      runner,
      MOVED_THERE,
    );
    if (back !== undefined && TranscriptOps.goesOn(context, back, now)) {
      SessionSql.reopen(sql, back, MOVED_THERE, now);
      keep(back.id);
      TranscriptOps.sessionReopened(context, back.id);
      SessionOps.recompact(context);
      return {
        session: back.id,
        again: true,
        live: MachineSql.makeLive(sql, accountId, back.id, now),
      };
    }
    const ref = { accountId, id: SessionOps.newSessionId() };
    SessionSql.insert(
      sql,
      {
        ...ref,
        runner,
        runnerOwnerId: agent.ownerId,
        // Whose machine it's on: never an organization, which starts nothing.
        startedBy: askedId,
        // Started by its person by hand, on their machine: what it's on is theirs to say, or a
        // supervisor's (set_goal), never an older run's carried over unasked.
        goal: null,
        message: null,
        renews: live?.id ?? null,
        resumes: null,
        cause: null,
        place: "computer",
        // On its person's own machine, its calls don't pass githost's door.
        metered: false,
      },
      now,
    );
    SessionSql.move(sql, ref, "running", now, { nativeId: body.nativeId });
    // A conversation of an earlier session's, resumed here, sends its transcript from its start.
    const earlier = SessionSql.selectNativeFrom(sql, ref, body.nativeId);
    if (earlier !== undefined) SessionSql.beganBy(sql, ref, earlier);
    keep(ref.id);
    const gen = MachineSql.makeLive(sql, accountId, ref.id, now);
    TranscriptOps.begin(context, ref.id, null);
    SessionOps.moveOldToPast(context);
    SessionOps.recompact(context);
    return { session: ref.id, again: false, live: gen };
  });
  return begun === undefined
    ? undefined
    : { ...begun, transcripts, earlier, pictures, subagents, yes };
}

/**
 * POST /session/machine/end: the agent itself, as its session on a machine ends (`ended`: the
 * conversation is over) or its plugin goes away without an end (`away`: asleep, and the same
 * conversation resumed is the same run). A session already ended, or not on a machine, is left.
 */
function endOnMachine(
  access: Account.ContextAccess,
  body: Machine.EndBody,
  now: number,
): void {
  const { context } = access;
  if (context.entity.type !== "Bot" || !AccountOps.isSelf(access))
    throw SessionOps.forbidden(
      "Only the agent itself ends its session on a machine",
    );
  const ref = { accountId: context.entity.accountId, id: body.session };
  context.storage.transactionSync(() => {
    const session = SessionSql.select(context.sql, ref);
    if (session === undefined || !Machine.onMachine(session.runner))
      throw SessionOps.noSession();
    if (body.how === "ended")
      endMachineSession(context, session, ENDED_THERE, now, "closed");
    else if (session.state === "running") {
      SessionSql.move(context.sql, ref, "asleep", now, {});
      SessionOps.recompact(context);
    }
  });
}

export {
  asleepOnMachine,
  ENDED_BY_HAND,
  endMachineSession,
  beginOnMachine,
  backOnMachine,
  endOnMachine,
};
