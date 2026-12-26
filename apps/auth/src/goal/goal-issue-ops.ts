// The issue that's an agent's goal, told to that issue's repository (githost#1131): what whoever set the goal writes
// there reaches the agent, though it was never assigned, so a comment asks nobody whose goal the issue is.
//
// - What was told last is kept (GoalIssueTold), so only a goal set, ended or taken up again queues anything: an agent
//   that goes idle and back to work tells nothing.
// - The one message reads the goal as it is when it runs, so changes that wait together are told once, and in order.
//   A goal that moved to another repository ends in the one it left.
// - Where it isn't kept (no such repository or issue, or the agent can't read there), it's told again a few times,
//   further and further apart: an agent just made gets its roles from a copy that may come after its goal
//   (access-set-ops.ts `reach/made-copy`). Nobody is told that it wasn't kept, or a goal would say whether a private
//   issue exists.
// - Calls: the repository's id from the directory (1), the repository left (1), the one it's in now (1).
import { isAgentId, repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as GoalsClient from "@githost/repo/goals-client";
import type * as Goals from "@githost/repo/goals";
import type * as Account from "../account/account.ts";
import * as AccountSql from "../account/account-sql.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import { signService } from "../sign.ts";
import * as Goal from "./goal.ts";
import * as GoalSql from "./goal-sql.ts";

/** goal/issue: tell the repository of the issue that's the agent's goal, as it is when this runs. */
interface GoalIssueMessage {
  readonly type: "goal/issue";
}

/** Calls a goal/issue message makes. */
const ISSUE_COST = 3;

/**
 * How long until a goal that wasn't kept is told again, after each time. Together longer than an agent's copied roles
 * may wait to be made (access-set-ops.ts COPY_WAITS: 30 minutes).
 */
const AGAIN_MS: readonly number[] = [
  15e3,
  60e3,
  4 * 60e3,
  15 * 60e3,
  60 * 60e3,
];

/** The goal while it's an issue the agent is held to; undefined otherwise, and once the agent is retired. */
function goalOnIssue(
  context: Account.Context,
): (Goal.Val & { readonly issue: Goal.Issue }) | undefined {
  const goal = GoalSql.select(context.sql, context.entity.accountId);
  if (goal === undefined || goal.issue === null || !Goal.isHeld(goal.state))
    return undefined;
  const entity = AccountSql.select(context.sql);
  return entity?.type === "Bot" && entity.retiredAt === null
    ? { ...goal, issue: goal.issue }
    : undefined;
}

/** No goal's version (they count up from 1): what was told is out of date, whatever the goal is. */
const NO_VERSION = 0;

/** When the repository is to hear of `goal`, given what it was told: 0 for now, undefined where it has heard. */
const dueAt = (
  goal: Goal.Val | undefined,
  told: GoalSql.IssueTold | undefined,
): number | undefined =>
  goal?.version === told?.version ? (told?.again ?? undefined) : 0;

/** Its goal changed, or it was retired: its issue's repository is to hear, where that says anything new. In a transaction. */
function changed(context: Account.Context): void {
  const due = dueAt(
    goalOnIssue(context),
    GoalSql.selectIssueTold(context.sql, context.entity.accountId),
  );
  if (due === undefined) return;
  QueueSql.ensure<GoalIssueMessage>(
    context.sql,
    { type: "goal/issue" },
    {
      priority: Queue.PRIORITY_FOREGROUND,
      ...(due === 0 ? {} : { scheduled: due }),
    },
  );
}

/**
 * Its issue's repository is to hear of the goal once more, whatever this account holds that it was told. For where the
 * two may no longer agree: storage that went back to a moment before (githost#1127) takes what was told back with the
 * goal, so both look settled here while the repository has since heard that the goal ended. In a transaction. Safe
 * twice: a repository told the same goal again changes nothing.
 */
function askTellAgain(context: Account.Context): void {
  const { accountId } = context.entity;
  const told = GoalSql.selectIssueTold(context.sql, accountId);
  if (told !== undefined)
    GoalSql.setIssueTold(context.sql, accountId, {
      repoId: told.repoId,
      version: NO_VERSION,
      refused: 0,
      again: null,
    });
  changed(context);
}

/** Tell one repository: whether it kept the goal. One that's gone keeps nothing. */
async function tellRepo(
  context: Account.Context,
  repoId: number,
  goal: Goals.On | null,
  chain: readonly number[],
): Promise<boolean> {
  const { entity } = context;
  if (entity.type !== "Bot") return false;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "goal/issue",
    aud: ["repo"],
    acting: { for: entity.accountId },
    rid: crypto.randomUUID(),
  });
  try {
    const { accepted } = await GoalsClient.tell(
      { RepoDomain: context.env.RepoDomain, token },
      repoId,
      { ownerId: entity.ownerId, chain, goal, at: Date.now() },
    );
    return accepted;
  } catch (error) {
    if (
      !(error instanceof HttpError) ||
      (error.status !== 404 && error.status !== 410)
    )
      throw error;
    return false;
  }
}

/** The goal/issue message: throws on a failed call, so the queue tries it again. */
async function tell(context: Account.Context, now = Date.now()): Promise<void> {
  const { sql, entity } = context;
  const { accountId } = entity;
  const goal = goalOnIssue(context);
  const told = GoalSql.selectIssueTold(sql, accountId);
  const due = dueAt(goal, told);
  if (due === undefined || due > now) {
    // Run before it's to be told again: it waits on.
    changed(context);
    return;
  }
  const chain = AgentsSql.selectTree(sql, accountId)?.chain ?? [];
  const [owner = "", name = ""] = goal?.issue.repository.split("/") ?? [];
  const repo =
    goal === undefined
      ? undefined
      : await repoByName(context.directory, owner, name);
  const left = told?.repoId ?? null;
  if (left !== null && left !== repo?.id)
    await tellRepo(context, left, null, chain);
  const kept =
    goal !== undefined &&
    repo !== undefined &&
    (await tellRepo(
      context,
      repo.id,
      {
        number: goal.issue.number,
        setBy: goal.setBy,
        setByPerson: isAgentId(goal.setBy)
          ? (chain.find((id) => !isAgentId(id)) ?? null)
          : null,
      },
      chain,
    ));
  const before =
    told === undefined || told.version !== goal?.version ? 0 : told.refused;
  const wait = kept ? undefined : AGAIN_MS[before];
  context.storage.transactionSync(() => {
    GoalSql.setIssueTold(
      sql,
      accountId,
      goal === undefined
        ? undefined
        : {
            repoId: repo?.id ?? null,
            version: goal.version,
            refused: kept ? 0 : before + 1,
            again: wait === undefined ? null : now + wait,
          },
    );
    // Changed while this was told, or to be told again.
    changed(context);
  });
}

export type { GoalIssueMessage as Message };
export { askTellAgain, changed, ISSUE_COST, tell };
