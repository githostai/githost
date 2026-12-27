// Whether a start that waited for its person's computer is still wanted, now that the computer is back (githost#1156).
//
// A start a person asks for on a computer that's off waits there however long that takes, so what it was for may be
// over by then: the issue closed, the goal marked done, the agent somebody else's. The computer's queue holds it and
// asks here (`runner/stands`); this answers the queue, which hands the start over or ends it (its jobs/stands).
// What was asked is kept as it was asked: only whether it's still wanted is judged.
//
// It's told to whoever asked when it isn't, once: they asked for something and are owed what became of it.
//
// Interleaving
// - every await: the session may be stopped meanwhile. The queue then finds its job over, and changes nothing.
import { accountsByIds, isAgentId, repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type * as Inbound from "@githost/lib/inbound";
import * as IssuesClient from "@githost/repo/issues-client";
import type * as Issues from "@githost/repo/issues";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import type * as Account from "../account/account.ts";
import { agentPage } from "../account/names.ts";
import * as Goal from "../goal/goal.ts";
import * as GoalSql from "../goal/goal-sql.ts";
import { signService } from "../sign.ts";
import * as StopOps from "../stop/stop-ops.ts";
import type * as Session from "./session.ts";
import * as SessionOps from "./session-ops.ts";
import * as SessionSql from "./session-sql.ts";
import * as TellingOps from "./telling-ops.ts";

/** `POST /session/stands`: the queue is told whether it's still wanted, and whoever asked for it why it isn't. */
async function answer(
  access: Account.ContextAccess,
  m: Inbound.RunnerStandsMessage,
  now: number,
): Promise<void> {
  const { context } = access;
  const { sql, entity } = context;
  SessionOps.requireActingFor(access, entity.accountId);
  if (m.agentId !== entity.accountId || entity.type !== "Bot") return;
  const session = SessionSql.select(sql, {
    accountId: entity.accountId,
    id: m.session,
  });
  const waits = session?.state === "starting" && session.runner === m.runner;
  const why = waits
    ? await whyNot(access, session)
    : "its session had ended already";
  // Told first: once the queue has heard, its session is over, and nothing would tell them on a second try.
  if (waits && why !== undefined)
    await TellingOps.tellNotStarted(
      access,
      entity,
      session.startedBy,
      {
        title: `${entity.login} wasn't ${session.renews === null ? "started" : "renewed"} on ${m.name}: ${why}`,
        url: agentPage(entity.login),
      },
      true,
      now,
      session.startedAt,
    );
  await RunnerQueueClient.tellStands(
    await SessionOps.runnerQueueAccess(access, "session"),
    { runnerId: m.runner },
    m.job,
    why === undefined ? { stands: true } : { stands: false, why },
  );
}

/** Why a start that waited isn't wanted any more, after "wasn't started: "; undefined while it is (≤ 4 calls). */
async function whyNot(
  access: Account.ContextAccess,
  session: Session.Val,
): Promise<string | undefined> {
  const { context } = access;
  const { sql, entity } = context;
  if (StopOps.markOf(context) !== undefined) return "it was stopped";
  const asker = (
    await accountsByIds(context.directory, [session.startedBy])
  ).get(session.startedBy);
  const [standing] =
    asker === undefined || isAgentId(asker.id)
      ? [null]
      : await StopOps.standingsOf(access, [
          { id: asker.id, kind: "user", login: asker.login },
        ]);
  if (standing === null || standing === undefined)
    return "whoever asked for it can't start it any more";
  const goal = GoalSql.select(sql, entity.accountId);
  if (goal === undefined) return undefined;
  if (!Goal.isHeld(goal.state)) {
    if (goal.stateAt <= session.startedAt) return undefined;
    return goal.state === "done"
      ? "its goal was marked done while it waited"
      : "its goal was taken off while it waited";
  }
  return goal.issue === null
    ? undefined
    : await whyIssueNot(access, session, goal.issue);
}

/** Why its goal's issue is no longer to be done (2 calls). */
async function whyIssueNot(
  access: Account.ContextAccess,
  { cause, startedAt }: Session.Val,
  on: Goal.Issue,
): Promise<string | undefined> {
  const { context } = access;
  const [owner = "", name = ""] = on.repository.split("/");
  const repo = await repoByName(context.directory, owner, name);
  const issue =
    repo === undefined ? undefined : await issueNow(access, repo.id, on.number);
  if (issue === undefined || (!issue.open && issue.closedAt === null))
    return "its issue isn't there any more";
  // Closed already when they started it on it: they chose that.
  if (!issue.open)
    return (issue.closedAt ?? 0) > startedAt
      ? "its issue was closed while it waited"
      : undefined;
  return cause?.kind === "assignment" &&
    cause.repo.repoId === repo?.id &&
    cause.issue === on.number &&
    !issue.stands
    ? "its issue was given to somebody else while it waited"
    : undefined;
}

/** The issue as it stands; undefined where its repository has none to give (1 call). */
async function issueNow(
  access: Account.ContextAccess,
  repoId: number,
  number: number,
): Promise<Issues.Standing | undefined> {
  const { context } = access;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "session",
    aud: ["repo"],
    acting: { for: context.entity.accountId },
    rid: access.rid,
  });
  try {
    return await IssuesClient.stillAssigned(
      { RepoDomain: context.env.RepoDomain, token },
      repoId,
      number,
    );
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 404 || error.status === 410)
    )
      return undefined;
    throw error;
  }
}

export { answer };
