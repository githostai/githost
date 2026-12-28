// The agent's goal as its home Tenant hears it (account/goal, docs/contributing/agents.md#the-row-every-list-reads listing row): what it
// is, where it stands, the claim on it and the last call. Its brief stays here, and a long sentence or reason
// is cut to a line. Search has the goal's own words whole, beside that line (githost#1127).
//
// Its home keeps every goal it was given, as a copy to search. This account can tell them all again (goal/tell-again):
// asked by an administrator, where the copy lacks some, and by itself once its storage went back to a moment before.
import { failureLine } from "@githost/lib/failure-line";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as TenantClient from "@githost/repo/tenant";
import type * as Account from "../account/account.ts";
import * as Session from "../session/session.ts";
import * as SessionSql from "../session/session-sql.ts";
import { signService } from "../sign.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import type * as GoalActor from "./goal-actor.ts";
import * as GoalIssueOps from "./goal-issue-ops.ts";
import * as Goal from "./goal.ts";
import * as GoalSql from "./goal-sql.ts";

/** An answer to a goal, as its home hears it. */
const callTold = (
  call: Goal.Called & { readonly by: number; readonly at: number },
): TenantClient.Listing.GoalCall => ({
  verdict: call.verdict,
  by: call.by,
  at: call.at,
  reason: Goal.leadOf(call.reason),
  evidence: call.evidence,
  ...(call.pull === undefined
    ? {}
    : { pull: { repo: call.pull.repo, number: call.pull.number } }),
});

/** Whether it has read the Not yet it still has to answer, for whoever sent it back (githost#1142). */
const readTold = (
  goal: Goal.Val,
): Pick<TenantClient.Listing.GoalCall, "read"> => {
  const call = Goal.standingNotYet(goal);
  return call === undefined || !Goal.isToldNotYet(call) || goal.heardAt === null
    ? {}
    : { read: { at: goal.heardAt === 0 ? null : goal.heardAt } };
};

/**
 * The session that was under way when it was given this goal, while that one hasn't read it: it's still on what it was asked
 * before (githost#1130). One that began with the goal had it from the start, and a Not yet is of a goal it has worked on.
 */
const unreadTold = (
  context: Account.Context,
  goal: Goal.Val,
): Pick<TenantClient.Listing.Goal, "unreadIn"> => {
  if (
    goal.heardAt !== 0 ||
    goal.state !== "working" ||
    Goal.standingNotYet(goal) !== undefined
  )
    return {};
  const live = SessionSql.selectLive(context.sql, context.entity.accountId);
  return live === undefined || live.startedAt >= goal.setAt
    ? {}
    : { unreadIn: live.id };
};

/** Its goal changed: its home hears it as it stands, and its issue's repository where that's new (goal-issue-ops.ts). In the transaction of the change; never set, nothing. */
function changed(context: Account.Context, now: number): void {
  const { accountId, type } = context.entity;
  const goal = GoalSql.select(context.sql, accountId);
  if (type !== "Bot" || goal === undefined) return;
  GoalIssueOps.changed(context);
  const call = goal.lastCall;
  StreamOps.record(
    context,
    {
      type: "account/goal",
      accountId,
      state: goal.state,
      sentence: Goal.leadOf(goal.sentence),
      words: goal.sentence,
      setBy: goal.setBy,
      setAt: goal.setAt,
      claim: goal.claim,
      lastCall: call === null ? null : { ...callTold(call), ...readTold(goal) },
      version: goal.version,
      ...unreadTold(context, goal),
    },
    now,
  );
  StreamOps.schedulePending(context, now);
}

/** It has read its goal as it is now, first said `at`: its home hears so where it was told that it hadn't, of a Not yet (githost#1142) or of a goal given to a session under way (githost#1130). In a transaction. */
function heard(
  context: Account.Context,
  goal: Goal.Val,
  at: number,
  now: number,
): void {
  const call = Goal.standingNotYet(goal);
  const told =
    (call !== undefined && Goal.isToldNotYet(call)) ||
    unreadTold(context, goal).unreadIn !== undefined;
  GoalSql.noteHeard(context.sql, context.entity.accountId, at);
  if (told) changed(context, now);
}

/** A goal it was given, with what came of it, from its acts: `after` are those on it since it was set, newest first. */
function toldOf(
  set: Goal.Act & { readonly kind: "set"; readonly goal: Goal.Words },
  after: readonly Goal.Act[],
): TenantClient.AskedFor.Told {
  const call = after.find((a) => a.kind === "call");
  const claim = after.find((a) => a.kind === "claim");
  const claimed = claim !== undefined && claim.seq > (call?.seq ?? 0);
  return {
    setAt: set.at,
    setBy: set.by,
    words: set.goal.sentence,
    state: after.some((a) => a.kind === "set")
      ? "cleared"
      : claimed
        ? "says_done"
        : call?.verdict === "done"
          ? "done"
          : "working",
    claim: claimed ? { at: claim.at, evidence: claim.evidence } : null,
    called: call === undefined ? null : callTold(call),
  };
}

/** Whether an act gave the agent a goal, rather than took one away. */
const isGiven = (
  act: Goal.Act,
): act is Goal.Act & { readonly kind: "set"; readonly goal: Goal.Words } =>
  act.kind === "set" && act.goal !== null;

/**
 * Tell its home every goal it was given again, from its queue, and the repository of the issue it has as a goal, which
 * may have heard otherwise since (githost#1131). One under way starts over.
 */
function askTellAgain(context: Account.Context): void {
  if (context.entity.type !== "Bot") return;
  GoalIssueOps.askTellAgain(context);
  QueueSql.enqueue<GoalActor.GoalTellAgain>(
    context.sql,
    { type: "goal/tell-again", before: null, until: null },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** Whether some of that is still to be told. */
const isTelling = (context: Account.Context): boolean =>
  QueueSql.pending(context.sql, "goal/tell-again");

/**
 * goal/tell-again: a page of its goals, newest first, to its home (1), and then the next. Each page says which stretch of
 * time it has every goal of, so one kept there that isn't so any more goes. Never throws: a failed call queues its own
 * successor.
 */
async function tellAgain(
  context: Account.Context,
  message: GoalActor.GoalTellAgain,
): Promise<void> {
  const { sql, entity, env } = context;
  const { accountId } = entity;
  // Read in the same moment as the goals, so none of them was set after it.
  const until = message.until ?? Date.now();
  const { acts, more } = GoalSql.selectGoalsPage(
    sql,
    accountId,
    message.before,
    TenantClient.AskedFor.MAX_TOLD,
  );
  const lastAct = GoalSql.select(sql, accountId)?.acts;
  const goals: TenantClient.AskedFor.Told[] = [];
  let since: Goal.Act[] = [];
  for (const act of acts) {
    if (!isGiven(act)) {
      since.push(act);
      continue;
    }
    // One for each moment, the later of two, and none past what the page covers, as where a clock stepped back.
    if (act.at < (goals.at(-1)?.setAt ?? until + 1))
      goals.push(toldOf(act, since));
    since = [];
  }
  const after = more ? (goals.at(-1)?.setAt ?? until + 1) - 1 : 0;
  const attempt = message.attempt ?? 0;
  try {
    const token = await signService({
      keys: env.SERVICE_KEYS,
      purpose: "replication",
      aud: ["repo"],
      acting: { for: accountId },
      rid: crypto.randomUUID(),
    });
    await TenantClient.tellGoals(
      { TenantDomain: env.TenantDomain, token },
      { tenantId: StreamOps.homeOf(entity) },
      { accountId, after, until, goals },
    );
  } catch (error) {
    console.error(failureLine("goal/tell-again: failed", error));
    context.storage.transactionSync(() => {
      QueueSql.enqueue(
        sql,
        { ...message, attempt: attempt + 1 },
        {
          priority: Queue.PRIORITY_BACKGROUND,
          scheduled: Date.now() + Session.listedRetryMs(attempt),
          failing: true,
        },
      );
    });
    return;
  }
  // Its present goal is on the first page. Answered or claimed while that was on its way, it may have reached its home
  // before the page did, which then put back what it was: the same page again.
  const moved =
    message.before === null && GoalSql.select(sql, accountId)?.acts !== lastAct;
  const oldest = acts.at(-1);
  if (!moved && (!more || oldest === undefined)) return;
  context.storage.transactionSync(() => {
    QueueSql.enqueue<GoalActor.GoalTellAgain>(
      sql,
      {
        type: "goal/tell-again",
        ...(moved || oldest === undefined
          ? { before: null, until: null }
          : { before: oldest.seq, until: after }),
      },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
  });
}

export { askTellAgain, changed, heard, isTelling, tellAgain };
