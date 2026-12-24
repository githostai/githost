// The repo-stands aspect: a repository an agent has a role on is deleted, and its session there ends, since nothing it
// does can be saved; it's restored, and the session goes on (githost#628). The agent itself isn't stopped: it can be
// started on something else meanwhile, and then the old session stays ended.
import { failureLine } from "@githost/lib/failure-line";
import { restorableRepoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as TenantClient from "@githost/repo/tenant";
import type * as Account from "../account/account.ts";
import * as Machine from "../machine/machine.ts";
import type * as Session from "../session/session.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as TellingOps from "../session/telling-ops.ts";
import * as SessionSql from "../session/session-sql.ts";
import { signService } from "../sign.ts";
import * as StopOps from "../stop/stop-ops.ts";
import * as RepoStandsSql from "./repo-stands-sql.ts";

/** An agent's session goes on, now that the repository it worked in is back. */
interface ResumeMessage {
  readonly type: "repo-stands/resume";
  readonly repoId: number;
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

const retryMs = (attempt: number): number =>
  Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_CAP_MS);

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

/**
 * Whether `session` works in the repository: its goal's, by any name it has had (1); with a goal in words, the one
 * whose hook or assignment started it, or in githost's container the one its machine was started for. Where none of
 * these names one, it works in the only repository it may write in, as its keys have it (docs/api/keys.md), so in this
 * one if it `writes` here and its home knows of no other (1). "All of" an owner's is always several.
 */
async function worksIn(
  access: Account.ContextAccess,
  session: Session.Val,
  repoId: number,
  writes: boolean,
): Promise<boolean> {
  const { context } = access;
  const { goal, cause } = session;
  if (goal !== null && "repo" in goal) {
    const [owner = "", name = ""] = goal.repo.split("/");
    const named = await restorableRepoByName(context.directory, owner, name);
    return named?.repo.id === repoId;
  }
  if (cause !== null) return cause.repo.repoId === repoId;
  const startedFor = session.metered
    ? SessionSql.selectMachine(context.sql, session.accountId).repoId
    : null;
  if (startedFor !== null) return startedFor === repoId;
  const { env, entity } = context;
  if (!writes || entity.type !== "Bot") return false;
  const { first, several } = await TenantClient.agentWrites(
    {
      TenantDomain: env.TenantDomain,
      token: await signService({
        keys: env.SERVICE_KEYS,
        purpose: "repo-stands",
        aud: ["repo"],
        acting: { for: entity.accountId },
        rid: access.rid,
      }),
    },
    { tenantId: entity.ownerId },
    [],
  );
  return !several && first.every((id) => id === repoId);
}

/**
 * What its maker is told the repository is called: as the session's goal or its start had it, which they know. Its
 * name now may be news to them, since an agent's role can outlast its maker's own.
 */
function knownName(session: Session.Val): string {
  const { goal, cause } = session;
  if (goal !== null && "repo" in goal) return goal.repo;
  return cause === null ? "the repository it worked in" : cause.repo.name;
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
      const had = RepoStandsSql.select(sql, repo.id);
      const session = had?.session ?? null;
      const goesOn = had?.goesOn === true;
      // It stays named here until it goes on, so a deletion before then still has it.
      RepoStandsSql.put(sql, { repoId: repo.id, at, deleted, session, goesOn });
      if (session !== null && goesOn)
        queueResume(context, { repoId: repo.id, session, attempt: 0 }, now);
    });
    return;
  }
  const newest = SessionSql.selectNewest(sql, entity.accountId);
  const here =
    newest !== undefined &&
    (await worksIn(access, newest, repo.id, body.writes === true))
      ? newest
      : undefined;
  if (!isNews()) return;
  const ended = context.storage.transactionSync((): boolean => {
    const had = RepoStandsSql.select(sql, repo.id);
    // As it stands now. One asleep spends nothing, so it's left, and only kept from waking by itself; one on a
    // person's own computer, with no runner of githost's there, can't be ended from here.
    const live = SessionSql.selectLive(sql, entity.accountId);
    const ends =
      here !== undefined &&
      live?.id === here.id &&
      live.state !== "asleep" &&
      !Machine.onMachine(live.runner);
    RepoStandsSql.put(sql, {
      repoId: repo.id,
      at,
      deleted,
      session: here?.id ?? null,
      // Deleted again before it went on: it still does.
      goesOn: ends || (had?.goesOn === true && had.session === here?.id),
    });
    return (
      ends &&
      SessionOps.stopEnded(context, { id: undefined, login: undefined }, now)
    );
  });
  const outside =
    here !== undefined &&
    Machine.onMachine(here.runner) &&
    (here.state === "running" || here.state === "starting");
  if (here === undefined || (!ended && !outside)) return;
  const name = knownName(here);
  if (outside) {
    await TellingOps.tellPerson(
      access,
      entity,
      entity.login +
        " is working on your own computer, and " +
        name +
        " was deleted. githost can't stop it there",
      "repo-deleted",
      now,
    );
    return;
  }
  const many = (who: string): string =>
    who +
    " of your agents stopped: " +
    name +
    " was deleted. If it's restored, they go on";
  await TellingOps.tellMaker(
    access,
    entity,
    entity.login +
      " stopped: " +
      name +
      " was deleted. If it's restored, it goes on",
    "repo-deleted",
    now,
    {
      incident: "repo-deleted:" + String(repo.id) + ":" + String(at),
      many: many("{n}"),
      uncounted: many("Some"),
    },
  );
}

/**
 * The repo-stands/resume message (must not be lost; never throws): the session the deletion ended, or kept from
 * waking, goes on, on the standing of whoever started it (SessionOps.goOnAfterStop). Nothing when the repository was deleted again meanwhile,
 * when it has other work, or while a stop holds it: a stop of everyone brings it back as it's lifted (putUnder). Its maker hears why one couldn't.
 */
async function resume(
  context: Account.Context,
  message: ResumeMessage,
): Promise<void> {
  const { repoId, session, attempt } = message;
  const { sql, entity } = context;
  const stands = RepoStandsSql.select(sql, repoId);
  if (stands?.session !== session || stands.deleted || !stands.goesOn) return;
  const again = (inMs: number, tries: number): void => {
    context.storage.transactionSync(() => {
      queueResume(
        context,
        { repoId, session, attempt: tries },
        Date.now() + inMs,
      );
    });
  };
  const over = async (refused: string | undefined): Promise<void> => {
    // Deleted again while this ran: it waits for the next restore.
    if (RepoStandsSql.select(sql, repoId)?.deleted === true) return;
    context.storage.transactionSync(() => {
      RepoStandsSql.letGo(sql, session);
    });
    if (refused === undefined || entity.type !== "Bot") return;
    const of = SessionSql.select(sql, {
      accountId: entity.accountId,
      id: session,
    });
    await TellingOps.tellMaker(
      { context, rid: crypto.randomUUID() },
      entity,
      entity.login +
        " didn't go on after " +
        (of === undefined ? "its repository" : knownName(of)) +
        " was restored: " +
        refused,
      "ended",
      Date.now(),
    );
  };
  try {
    const live = SessionSql.selectLive(sql, entity.accountId);
    if (
      live?.id === session &&
      live.state === "asleep" &&
      StopOps.markOf(context) === undefined
    ) {
      const woken = await SessionOps.wakeFromQueue(
        context,
        live,
        "repo-stands/resume",
      );
      if (woken !== "later") await over(undefined);
      else if (attempt < TRIES) again(retryMs(attempt), attempt + 1);
      else await over("githost couldn't wake it");
      return;
    }
    const went = await SessionOps.goOnAfterStop(context, session, Date.now());
    if (went === "ending") again(ENDING_MS, attempt);
    else if (went !== undefined) await over(went.refused);
    else await over(neverBegan(context, session));
  } catch (error) {
    console.error(
      failureLine(`repo-stands/resume: ${String(entity.accountId)}`, error),
    );
    if (attempt < TRIES) again(retryMs(attempt), attempt + 1);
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
