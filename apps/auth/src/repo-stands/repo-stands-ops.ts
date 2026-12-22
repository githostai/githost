// The repo-stands aspect: a repository an agent has a role on is deleted, and its session there ends, since nothing it
// does can be saved; it's restored, and the session goes on (githost#628). The agent itself isn't stopped: it can be
// started on something else meanwhile, and then the old session stays ended.
import { restorableRepoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as Machine from "../machine/machine.ts";
import type * as Session from "../session/session.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as SessionSql from "../session/session-sql.ts";
import * as StopOps from "../stop/stop-ops.ts";
import * as RepoStandsSql from "./repo-stands-sql.ts";

/** An agent's session goes on, now that the repository it worked in is back. */
interface ResumeMessage {
  readonly type: "repo-stands/resume";
  readonly repo: { readonly id: number; readonly name: string };
  readonly session: string;
  /** Failures before it. */
  readonly attempt: number;
}

/** A session still ending is looked at again this much later. */
const ENDING_MS = 5_000;
/** A failed try is made again after this, doubling up to the cap. */
const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 5 * 60_000;
/** Tries before its maker hears it couldn't: about ten minutes. */
const TRIES = 8;

const queueResume = (
  context: Account.Context,
  message: Omit<ResumeMessage, "type">,
  at: number,
): void => {
  QueueSql.enqueue<ResumeMessage>(
    context.sql,
    { type: "repo-stands/resume", ...message },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
};

/** Its session, if it's at work: one asleep spends nothing, and there's nothing to end. */
function working(context: Account.Context): Session.Val | undefined {
  const live = SessionSql.selectLive(context.sql, context.entity.accountId);
  return live?.state === "asleep" ? undefined : live;
}

/**
 * Whether `session` works in the repository: its goal's, by any name it has had (1); with a goal in words, the one
 * whose hook or assignment started it, or in githost's container the one its machine was started for.
 */
async function worksIn(
  context: Account.Context,
  session: Session.Val,
  repoId: number,
): Promise<boolean> {
  const { goal, cause } = session;
  if (goal !== null && "repo" in goal) {
    const [owner = "", name = ""] = goal.repo.split("/");
    const named = await restorableRepoByName(context.directory, owner, name);
    return named?.repo.id === repoId;
  }
  if (cause !== null) return cause.repo.repoId === repoId;
  return (
    session.metered &&
    SessionSql.selectMachine(context.sql, session.accountId).repoId === repoId
  );
}

/**
 * POST /session/repo-stands: a repository was deleted or restored. An older word than the one it has changes nothing.
 * Its maker hears of an end (1), with everyone else's agents of theirs it ended as one line.
 */
async function hear(
  access: Account.ContextAccess,
  body: Inbound.RepoStandsMessage,
): Promise<void> {
  const { context } = access;
  const { sql, entity } = context;
  if (body.agentId !== entity.accountId)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "agentId: this agent's",
    });
  if (entity.type !== "Bot") return;
  const { repo, deleted, at } = body;
  const isNews = (): boolean => {
    const had = RepoStandsSql.select(sql, repo.id);
    return had === undefined || had.at < at;
  };
  if (!isNews()) return;
  const now = Date.now();
  if (!deleted) {
    context.storage.transactionSync(() => {
      const session = RepoStandsSql.select(sql, repo.id)?.session ?? null;
      // Its session stays named here until it goes on, so a deletion before then still has it.
      RepoStandsSql.put(sql, { repoId: repo.id, at, deleted, session });
      if (session !== null)
        queueResume(context, { repo, session, attempt: 0 }, now);
    });
    return;
  }
  const before = working(context);
  const here =
    before !== undefined && (await worksIn(context, before, repo.id))
      ? before
      : undefined;
  if (!isNews()) return;
  // On a person's own computer, with no runner of githost's there, nothing can end it from here.
  const outside = here !== undefined && Machine.onMachine(here.runner);
  const ended = context.storage.transactionSync((): boolean => {
    const ends =
      !outside && here?.id === working(context)?.id ? here : undefined;
    const waiting = RepoStandsSql.select(sql, repo.id)?.session ?? null;
    RepoStandsSql.put(sql, {
      repoId: repo.id,
      at,
      deleted,
      session: ends?.id ?? waiting,
    });
    return (
      ends !== undefined &&
      SessionOps.stopEnded(context, { id: undefined, login: undefined }, now)
    );
  });
  if (ended)
    await SessionOps.tellMaker(
      access,
      entity,
      entity.login +
        " stopped: " +
        repo.name +
        " was deleted. If it's restored, it goes on",
      "repo-deleted",
      now,
      {
        incident: "repo-deleted:" + String(repo.id) + ":" + String(at),
        many:
          "{n} of your agents stopped: " +
          repo.name +
          " was deleted. If it's restored, they go on",
        uncounted:
          "Some of your agents stopped: " +
          repo.name +
          " was deleted. If it's restored, they go on",
      },
    );
  else if (outside)
    await SessionOps.tellPerson(
      access,
      entity,
      entity.login +
        " is working in " +
        repo.name +
        ", which was deleted. It's on your own computer, so only you can stop it",
      "repo-deleted",
      now,
    );
}

/**
 * The repo-stands/resume message (must not be lost; never throws): the session the deletion ended goes on, on the
 * standing of whoever started it (SessionOps.goOnAfterStop). Nothing when the repository was deleted again meanwhile,
 * when someone stopped the agent, or when it has other work. Its maker hears why one couldn't.
 */
async function resume(
  context: Account.Context,
  message: ResumeMessage,
): Promise<void> {
  const { repo, session, attempt } = message;
  const { sql, entity } = context;
  const stands = RepoStandsSql.select(sql, repo.id);
  if (stands?.session !== session || stands.deleted) return;
  const again = (inMs: number, tries: number): void => {
    context.storage.transactionSync(() => {
      queueResume(
        context,
        { repo, session, attempt: tries },
        Date.now() + inMs,
      );
    });
  };
  const over = async (refused: string | undefined): Promise<void> => {
    context.storage.transactionSync(() => {
      RepoStandsSql.letGo(sql, session);
    });
    if (refused === undefined || entity.type !== "Bot") return;
    await SessionOps.tellMaker(
      { context, rid: crypto.randomUUID() },
      entity,
      entity.login +
        " didn't go on after " +
        repo.name +
        " was restored: " +
        refused,
      "ended",
      Date.now(),
    );
  };
  try {
    const went = await SessionOps.goOnAfterStop(context, session, Date.now());
    if (went === "ending") again(ENDING_MS, attempt);
    else if (went !== undefined) await over(went.refused);
    else await over(neverBegan(context, session));
  } catch (error) {
    console.error("repo-stands/resume:", entity.accountId, error);
    if (attempt < TRIES)
      again(Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_CAP_MS), attempt + 1);
    else await over("githost couldn't start it");
  }
}

/** Why a session has nothing to go on with, where that's because it ended before it began; undefined otherwise. */
function neverBegan(
  context: Account.Context,
  session: string,
): string | undefined {
  const { sql, entity } = context;
  const newest = SessionSql.selectNewest(sql, entity.accountId);
  return newest?.id === session &&
    newest.nativeId === null &&
    StopOps.markOf(context) === undefined
    ? "it hadn't begun when that was deleted. Start it again"
    : undefined;
}

export type { ResumeMessage };
export { hear, resume };
