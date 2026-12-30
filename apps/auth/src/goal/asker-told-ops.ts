// Telling the agents that wrote to this one that it stopped (asker-ops.ts, githost#1198): whether it has, whether each
// still wants to hear it, and the words.
import { failureLine } from "@githost/lib/failure-line";
import { isAgentId } from "@githost/directory/read";
import * as Inbound from "@githost/lib/inbound";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as TenantClient from "@githost/repo/tenant";
import type * as Account from "../account/account.ts";
import * as Ending from "../session/ending.ts";
import * as Session from "../session/session.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as SessionSql from "../session/session-sql.ts";
import { signService } from "../sign.ts";
import * as StopOps from "../stop/stop-ops.ts";
import * as AskerSql from "./asker-sql.ts";
import type * as GoalActor from "./goal-actor.ts";
import * as Goal from "./goal.ts";
import * as GoalClient from "./goal-client.ts";
import * as GoalOps from "./goal-ops.ts";
import * as GoalSql from "./goal-sql.ts";

/**
 * Whether it rests on something that will move it: a question it asked, or work of its own (a review, a check, a watch).
 * Its last word to somebody, not said to be a question, isn't that: it's usually its report.
 */
function restsOn(rest: Session.Rest | null): boolean {
  if (rest === null || rest.as !== "waiting") return false;
  const open = rest.what.filter((w) => w.answeredAt === undefined);
  return (
    open.some((w) => w.asks === true || GoalOps.isOwnWork(w.on)) ||
    rest.on.some(
      (on) => GoalOps.isOwnWork(on) && !rest.what.some((w) => w.on === on),
    )
  );
}

/** How it stopped, in words that follow its login; undefined while it works, waits, or goes on by itself. */
function stopped(context: Account.Context): string | undefined {
  const { sql, entity } = context;
  if (entity.type !== "Bot") return undefined;
  if (entity.retiredAt !== null) return "has retired";
  if (StopOps.markOf(context) !== undefined) return "has been stopped";
  const { accountId } = entity;
  const open = SessionSql.selectOpen(sql, accountId);
  const { stopped: against, retries } = SessionOps.againstOf(
    context,
    SessionSql.selectState(sql, accountId)?.heldAt ?? null,
    open,
    false,
  );
  // Starting, or its last session ending: what comes next says so in its turn.
  if (retries || open?.state === "starting" || open?.state === "stopping")
    return undefined;
  // Out of Claude usage till a time that's known: it's woken then, and goes on.
  if (against !== null && against.until !== null) return undefined;
  if (against !== null && Ending.isCause(against.cause)) {
    const place = (open ?? SessionSql.selectNewest(sql, accountId))?.place;
    return (
      "stopped, and can't go on by itself: " +
      Ending.sentence(against.cause, null, "", false, place ?? null)
    );
  }
  if (open === undefined) return "has stopped: its session ended";
  const { doing } = open;
  if (open.state === "running") {
    if (
      doing === null ||
      doing.activity !== "idle" ||
      doing.activitySince < open.since ||
      doing.waits !== null
    )
      return undefined;
  } else if (open.waitsUntil !== null || open.wakeAgainAt !== null)
    return undefined;
  // A time it set itself wakes it, asleep too. What it had left running went with its machine.
  if ((doing?.wakeAt ?? null) !== null) return undefined;
  return restsOn(GoalSql.selectRest(sql, open))
    ? undefined
    : "has finished its turn, and nothing of its is still running";
}

/**
 * goal/over: it may have stopped. Where it has, each agent that wrote to it by name is to be told, but whoever set the
 * goal it still holds, who hears of that itself (goal-ops.ts rest and claim). Where it hasn't, they're kept until it does.
 */
function over(context: Account.Context, now: number): void {
  const { sql, entity } = context;
  const how = stopped(context);
  if (how === undefined) return;
  const goal = GoalSql.select(sql, entity.accountId);
  const setBy =
    goal !== undefined && Goal.isHeld(goal.state) ? goal.setBy : undefined;
  context.storage.transactionSync(() => {
    for (const { by, at, waits } of AskerSql.take(sql, entity.accountId))
      if (by !== setBy)
        QueueSql.enqueue<GoalActor.GoalOverTell>(
          sql,
          {
            type: "goal/over-tell",
            to: by,
            asked: at,
            at: now,
            how,
            ...(waits ? { waits: true as const } : {}),
          },
          { priority: Queue.PRIORITY_BACKGROUND },
        );
  });
}

/** GET /goal/awaits: at an agent, whether it wants to hear that `other`, whom it wrote to, has stopped. */
function awaits(access: Account.ContextAccess, other: number): Goal.Awaits {
  SessionOps.requireActingFor(access, other);
  const { context } = access;
  const { sql, entity } = context;
  const no: Goal.Awaits = { wants: false, ownerId: null };
  if (
    entity.type !== "Bot" ||
    entity.retiredAt !== null ||
    entity.revokedAt !== null ||
    StopOps.markOf(context) !== undefined
  )
    return no;
  const goal = GoalSql.select(sql, entity.accountId);
  if (goal === undefined || !Goal.isOpen(goal.state)) return no;
  // Whatever its last turn's end said it waits on: that names one of several, or its person alone where it asked them,
  // so an end left out for it may be the one it sleeps for. An end it had no use for costs it a short turn.
  return { wants: true, ownerId: entity.ownerId };
}

/** `?agent=`: the one that stopped. */
function parseOther(url: URL): number {
  const id = Number(url.searchParams.get("agent"));
  if (!Number.isSafeInteger(id) || !isAgentId(id))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "agent: the id of the agent that stopped",
    });
  return id;
}

/** How often it's asked what the agent last said, before the asker is told without that. */
const ASKS_SAID = 3;

/**
 * What it said in its status since it was asked, as the message quotes it (1 call), or that it said nothing. "" where
 * that can't be read: the asker sleeps until it's told that the other stopped, so nothing of the status may hold that up.
 */
async function statusWords(
  context: Account.Context,
  ownerId: number,
  { asked, at, attempt }: GoalActor.GoalOverTell,
): Promise<string> {
  try {
    const said = GoalOps.saidWords(asked, await lastSaid(context, ownerId), at);
    return said === ""
      ? "\n\nIt has said nothing in its status since you wrote."
      : said;
  } catch (error) {
    if (!SessionOps.isFinalRefusal(error) && (attempt ?? 0) + 1 < ASKS_SAID)
      throw error;
    console.error(
      failureLine("goal/over-tell: told without its status", error),
    );
    return "";
  }
}

/** What it last said it was on, from its home (1 call); null where it never said. */
async function lastSaid(
  context: Account.Context,
  ownerId: number,
): Promise<Goal.Said | null> {
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "status",
    aud: ["repo"],
    acting: { for: context.entity.accountId },
    rid: crypto.randomUUID(),
  });
  const { own } = await TenantClient.statusSince(
    { TenantDomain: context.env.TenantDomain, token },
    { tenantId: ownerId },
  );
  return own === null ? null : { text: own.text, at: own.at };
}

/**
 * goal/over-tell: to one that wrote to it, if it still wants to hear (1), with what the agent last said where that one is above it (1), as a message
 * from the agent (goal/message, which has its own tries and leaves the status out where they may not read it).
 */
async function tell(
  context: Account.Context,
  message: GoalActor.GoalOverTell,
): Promise<void> {
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const { to, at, how } = message;
  try {
    const { wants, ownerId } = await GoalClient.awaits(
      {
        AccountDomain: context.env.AccountDomain,
        token: await signService({
          keys: context.env.SERVICE_KEYS,
          purpose: "goal",
          aud: ["auth"],
          acting: { for: agent.accountId },
          rid: crypto.randomUUID(),
        }),
      },
      { accountId: to },
      agent.accountId,
    );
    if (!wants) return;
    // Why is its owner's affair: a spent budget, a machine, a sign-in. An agent of anybody else's that wrote to it, as on a
    // public repository, hears only that it stopped.
    const above = GoalOps.chainOf(context).includes(to);
    const ours = ownerId === agent.ownerId || above;
    // Nobody else is shown its status (tellMessage), so it isn't asked for.
    const said = above
      ? await statusWords(context, agent.ownerId, message)
      : undefined;
    context.storage.transactionSync(() => {
      GoalOps.enqueueMessage(
        context,
        {
          to,
          from: agent.accountId,
          at,
          text: `${agent.login} ${ours ? how : "has stopped"}. You wrote to it or gave it work, so githost tells you, this once. What it did is where you asked, or in what it changed: look before you go on, and write to it again if there's more for it to do.`,
          said,
          // One that leads it needs to hear, however it asked.
          ...(message.waits === true && !above ? { waits: true as const } : {}),
        },
        Inbound.overMessageId(agent.accountId, at),
      );
    });
  } catch (error) {
    // A refusal too: for a few minutes after a deploy, an object may not know the route yet.
    const attempt = (message.attempt ?? 0) + 1;
    console.error(failureLine("goal/over-tell: failed", error));
    if (attempt >= TRIES) return;
    QueueSql.enqueue<GoalActor.GoalOverTell>(
      context.sql,
      { ...message, attempt },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + Session.listedRetryMs(attempt - 1),
        failing: true,
      },
    );
  }
}

/** Then it's let go: past any deploy. */
const TRIES = 20;

export { awaits, over, parseOther, tell };
