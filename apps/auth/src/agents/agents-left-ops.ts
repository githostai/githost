// A member left an organization: at its Account, the tokens they made for each
// of its agents end, a page of agents a step (MemberLeft's cursor), each agent's Account asked to
// revoke them (POST /tokens/made-by, or /tokens/owner-demoted, 1 each). Their authority over the agents themselves already ends
// at the time of each call (AccountOps.isChainMember); this ends the credentials they took with them,
// and the same call stops each agent they head, with its session (SessionOps.stopCreatorLeft). Those
// agents can do nothing there any more, so its owners are told which stopped, once.
//
// An owner made a member has a walk of the same shape and a cursor of its own (OwnerDemoted): the
// tokens they made for agents they don't head end, since a member couldn't make them. Nothing stops
// and nobody is told: the agents they head are still theirs to run. The two walks never take each
// other's place, so someone demoted and then removed has both, each whole.
//
// Either way, the computers they added here end too (RunnerOps.endAddedByLater): only an owner adds one.
import { failureLine } from "@githost/lib/failure-line";
import { accountsByIds } from "@githost/directory/read";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import type * as Credential from "../credential/credential.ts";
import * as CredentialClient from "../credential/credential-client.ts";
import * as NoticeOps from "../notice/notice-ops.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import { signService } from "../sign.ts";
import type * as Agents from "./agents.ts";
import * as AgentsSql from "./agents-sql.ts";

/** Agents a step asks: each one call. */
const MEMBER_LEFT_PAGE = 8;

/** A step's subrequests at most: the first one's directory read of who left, and its agents. */
const MEMBER_LEFT_COST = 1 + MEMBER_LEFT_PAGE;

/** askMade's subrequests at most: the agent, and the directory's read of who left. */
const MADE_COST = 2;

/** Stopped agents the owners' notice names; it counts the rest. */
const STOPPED_NAMED = 3;

/** After a failed call, the step is tried again this much later: 30 s. */
const MEMBER_LEFT_RETRY_MS = 30_000;

const STEP = {
  left: "agents/member-left",
  demoted: "agents/owner-demoted",
} as const satisfies Record<Agents.StandingLost, string>;

function queueStep(
  context: Account.Context,
  lost: Agents.StandingLost,
  memberId: number,
  scheduled: number,
): void {
  QueueSql.enqueue(
    context.sql,
    { type: STEP[lost], memberId },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled },
  );
}

/** A call failed: the step again in MEMBER_LEFT_RETRY_MS, and an administrator told if it goes on. */
function retryStep(
  context: Account.Context,
  lost: Agents.StandingLost,
  memberId: number,
): void {
  QueueSql.enqueue(
    context.sql,
    { type: STEP[lost], memberId },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: Date.now() + MEMBER_LEFT_RETRY_MS,
      failing: true,
    },
  );
}

/**
 * POST /agents/member-left and /agents/owner-demoted: at `at`, `memberId` left this organization, or
 * went from an owner of it to a member (the githost-member-left consumer, under `S(auth, member-left)`). The walk starts, or
 * starts again for a newer change of that kind; an older or repeated message changes nothing. No call:
 * the walk runs on the queue.
 */
function memberLeft(
  context: Account.Context,
  lost: Agents.StandingLost,
  { memberId, at }: Agents.MemberLeftBody,
  now: number,
): void {
  if (context.entity.type !== "Organization")
    throw new HttpError({
      status: 422,
      type: "not-organization",
      message: "Only an organization's members leave it",
    });
  context.storage.transactionSync(() => {
    if (!AgentsSql.putMemberLeft(context.sql, lost, memberId, at)) return;
    queueStep(context, lost, memberId, now);
    // Either way they may no longer add a computer here, so those they added by then end (githost#549).
    RunnerOps.endAddedByLater(context, memberId, at);
  });
}

/**
 * Tell the organization's owners which agents stopped because `memberId` left at `at`: once per
 * leaving, naming a few and counting the rest, up to as many as one read walks; or, with `agentId`, of that one, made since they were
 * told. Nothing when they headed no live agent. The directory says who they were (1).
 */
async function noticeStopped(
  context: Account.Context,
  memberId: number,
  at: number,
  agentId?: number,
): Promise<void> {
  const { sql, entity } = context;
  // With each last read, with no await between: an agent made from here on isn't in the walk's notice.
  const told = (): void => {
    if (agentId === undefined) AgentsSql.tellMemberLeft(sql, memberId, at);
  };
  const stopped = () =>
    agentId === undefined
      ? AgentsSql.selectHeadedBy(sql, memberId, STOPPED_NAMED)
      : AgentsSql.selectHeadedOne(sql, memberId, agentId);
  const before = stopped();
  if (before.total === 0) {
    told();
    return;
  }
  const people = await accountsByIds(context.directory, [memberId]);
  const who = people.get(memberId)?.login ?? "A member";
  // Read after the await: an agent adopted meanwhile isn't stopped.
  const { names, total, more } = stopped();
  told();
  if (total === 0) return;
  const org = entity.login;
  const rest = total - names.length;
  // At least one live agent, so at least one name.
  const named =
    names.map((name) => org + "/" + name).join(", ") +
    (more ? " and others" : rest === 0 ? "" : " and " + String(rest) + " more");
  const one = total === 1 && !more;
  NoticeOps.record(
    context,
    "creator-left:" +
      String(memberId) +
      ":" +
      String(at) +
      (agentId === undefined ? "" : ":" + String(agentId)),
    who +
      " left " +
      org +
      ", so " +
      (one
        ? "an agent"
        : (more ? "at least " : "") +
          String(total) +
          (total === 1 ? " agent" : " agents")) +
      " there stopped: " +
      named +
      ". An owner can take " +
      (one ? "it" : "each") +
      " over, on its page, to bring it back.",
    "/orgs/" + encodeURIComponent(org) + "/agents",
    Date.now(),
  );
}

/** What a walk for `memberId` asks an agent's Account with. */
const walkSeal = (context: Account.Context, memberId: number) =>
  signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "member-left",
    aud: ["auth"],
    acting: { for: memberId },
    rid: crypto.randomUUID(),
  });

/**
 * One step: a leaving's first tells the owners what stopped (noticeStopped, 1). Then up to MEMBER_LEFT_PAGE
 * agents past the cursor have the member's tokens revoked, in order; the cursor moves past each that
 * answered, and stays at one that has more to end. A failure stops the step there and tries again later; a full page queues the next at
 * once; a short one ends the walk. Never throws.
 */
async function step(
  context: Account.Context,
  lost: Agents.StandingLost,
  memberId: number,
): Promise<void> {
  const walk = AgentsSql.selectMemberLeft(context.sql, lost, memberId);
  if (walk === undefined) return;
  if (lost === "left" && !walk.told) {
    try {
      await noticeStopped(context, memberId, walk.at);
    } catch (error) {
      console.error(
        failureLine(
          `member-left: the owners' notice ${String(memberId)}`,
          error,
        ),
      );
      retryStep(context, lost, memberId);
      return;
    }
  }
  const ids = AgentsSql.ownedIdsAfter(
    context.sql,
    walk.after,
    MEMBER_LEFT_PAGE,
  );
  const token = await walkSeal(context, memberId);
  let after = walk.after;
  for (const accountId of ids) {
    let more: Credential.MadeByMore | undefined;
    try {
      more = await CredentialClient.revokeTokensMadeBy(
        { AccountDomain: context.env.AccountDomain, token },
        { accountId },
        lost,
        { memberId, at: walk.at },
      );
    } catch (error) {
      console.error(
        failureLine(
          `member-left: an agent didn't answer ${String(accountId)}`,
          error,
        ),
      );
      AgentsSql.advanceMemberLeft(context.sql, lost, memberId, walk.at, after);
      retryStep(context, lost, memberId);
      return;
    }
    // It has more of their tokens than one ask ends: the next step begins with it again.
    if (more !== undefined) {
      AgentsSql.advanceMemberLeft(context.sql, lost, memberId, walk.at, after);
      queueStep(context, lost, memberId, Date.now());
      return;
    }
    after = accountId;
  }
  // A newer one heard during the calls restarted the walk: leave its cursor alone.
  if (AgentsSql.selectMemberLeft(context.sql, lost, memberId)?.at !== walk.at)
    return;
  if (ids.length < MEMBER_LEFT_PAGE) {
    AgentsSql.finishMemberLeft(context.sql, lost, memberId, Date.now());
    return;
  }
  AgentsSql.advanceMemberLeft(context.sql, lost, memberId, walk.at, after);
  queueStep(context, lost, memberId, Date.now());
}

/**
 * How long before its making's `startedAt` a walk may have finished and still count: 10 s. Each try at
 * a making judges its maker's standing again, after `startedAt` is taken, so that's when the latest try
 * began, however long ago the first did. Neither judgment reads anything that lags: a person's role is
 * the organization's Tenant's (membersWhich), and an agent's stop and token are its own Account's
 * (TreeOps.startMaking). A walk changes the standing it judges before it finishes, so one that finished
 * before the judgment finished before `startedAt` by this object's clock. The margin is for the agent's
 * Account's clock, which is another machine's.
 */
const JUDGED_BEFORE_MS = 10_000;

/**
 * In the transaction that makes `agentId` one of this organization's agents: a walk asks only made
 * agents, so one for `people` (the head of its chain, and whoever its first token came from) that ran
 * while it was being made may have passed it by. Each such walk asks it now, from the queue. One that
 * starts later finds it. Rows only: usually there's no walk, and nothing is queued.
 */
function made(
  context: Account.Context,
  agentId: number,
  people: ReadonlySet<number>,
  startedAt: number,
  now: number,
): void {
  for (const memberId of people)
    for (const lost of ["left", "demoted"] as const) {
      const walk = AgentsSql.selectWalkSince(
        context.sql,
        lost,
        memberId,
        startedAt - JUDGED_BEFORE_MS,
      );
      if (walk !== undefined)
        QueueSql.enqueue(
          context.sql,
          {
            type: "agents/made",
            agentId,
            lost,
            memberId,
            at: walk.at,
            tell: lost === "left" && walk.told,
          },
          { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
        );
    }
}

/**
 * The agents/made message: the walk's ask (step), of the one agent it passed by (1), and its owners told
 * (1) if the walk's own notice went out without it (`tell`). Asked again from the queue while it may have
 * more of their tokens than one ask ends. Throws when the agent doesn't answer, and it's tried again:
 * both do nothing a second time.
 */
async function askMade(
  context: Account.Context,
  message: Agents.MadeMessage,
): Promise<void> {
  const { agentId, lost, memberId, at, tell } = message;
  const more = await CredentialClient.revokeTokensMadeBy(
    {
      AccountDomain: context.env.AccountDomain,
      token: await walkSeal(context, memberId),
    },
    { accountId: agentId },
    lost,
    { memberId, at },
  );
  if (more !== undefined) {
    QueueSql.enqueue(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: Date.now(),
    });
    return;
  }
  if (tell) await noticeStopped(context, memberId, at, agentId);
}

export { MADE_COST, MEMBER_LEFT_COST, askMade, made, memberLeft, step };
