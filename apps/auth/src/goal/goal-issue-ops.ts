// The issue that's an agent's goal, told to that issue's repository (githost#1131): what whoever set the goal writes
// there reaches the agent, though it was never assigned, so a comment asks nobody whose goal the issue is.
//
// - What was told last is kept (GoalIssueTold), so only a goal set, ended or taken up again queues anything: an agent
//   that goes idle and back to work tells nothing.
// - The one message reads the goal as it is when it runs, so changes that wait together are told once, and in order.
//   A goal that moved to another repository ends in the one it left.
// - A repository that isn't there, or that the agent can't read, answers nothing anybody sees.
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

/** Its goal changed, or it was retired: its issue's repository is to hear, where that says anything new. In a transaction. */
function changed(context: Account.Context): void {
  const told = GoalSql.selectIssueTold(context.sql, context.entity.accountId);
  if (goalOnIssue(context)?.version === told?.version) return;
  QueueSql.ensure<GoalIssueMessage>(
    context.sql,
    { type: "goal/issue" },
    { priority: Queue.PRIORITY_FOREGROUND },
  );
}

/** Tell one repository. One that's gone has nobody to tell. */
async function tellRepo(
  context: Account.Context,
  repoId: number,
  goal: Goals.On | null,
  chain: readonly number[],
): Promise<void> {
  const { entity } = context;
  if (entity.type !== "Bot") return;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "goal/issue",
    aud: ["repo"],
    acting: { for: entity.accountId },
    rid: crypto.randomUUID(),
  });
  try {
    await GoalsClient.tell(
      { RepoDomain: context.env.RepoDomain, token },
      repoId,
      { ownerId: entity.ownerId, chain, goal, at: Date.now() },
    );
  } catch (error) {
    if (
      !(error instanceof HttpError) ||
      (error.status !== 404 && error.status !== 410)
    )
      throw error;
  }
}

/** The goal/issue message: throws on a failed call, so the queue tries it again. */
async function tell(context: Account.Context): Promise<void> {
  const { sql, entity } = context;
  const { accountId } = entity;
  const goal = goalOnIssue(context);
  const told = GoalSql.selectIssueTold(sql, accountId);
  if (goal?.version === told?.version) return;
  const chain = AgentsSql.selectTree(sql, accountId)?.chain ?? [];
  const [owner = "", name = ""] = goal?.issue.repository.split("/") ?? [];
  const repo =
    goal === undefined
      ? undefined
      : await repoByName(context.directory, owner, name);
  const left = told?.repoId ?? null;
  if (left !== null && left !== repo?.id)
    await tellRepo(context, left, null, chain);
  if (goal !== undefined && repo !== undefined)
    await tellRepo(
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
    );
  context.storage.transactionSync(() => {
    GoalSql.setIssueTold(
      sql,
      accountId,
      goal === undefined
        ? undefined
        : { repoId: repo?.id ?? null, version: goal.version },
    );
    // Changed while this was told.
    changed(context);
  });
}

export type { GoalIssueMessage as Message };
export { changed, ISSUE_COST, tell };
