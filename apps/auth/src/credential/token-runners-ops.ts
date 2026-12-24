// The computers a person's own full-access tokens added (githost#549), at the person's object
// (TokenRunner). A computer added with a token never outlives it: it carries the token's end from the
// moment it's made (POST /tokens/:tokenId/runners, as it collects its credential), and when the token
// ends early, revoked alone or with the rest, or with the account, each computer's owner hears of it
// here, a page of computers a step (credential/runners-end), each retried until it's heard. The owner
// removes the computer as any removal does, so its socket closes and the sessions on it end
// (RunnerOps.applyEnd). A token that only runs out sends nothing: its computers end at their own end.
//
// A computer on the person's own account is in this object, and is held to its token at every use
// (RunnerOps.requireLiveRunner). An organization's is in another object, so its end arrives from here:
// soon, but not at its next use. Its expiry holds at use either way.
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as RunnerClient from "../runner/runner-client.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import { signService } from "../sign.ts";
import type * as CredentialActor from "./credential-actor.ts";
import * as CredentialSql from "./credential-sql.ts";
import * as Credential from "./credential.ts";

/** Computers a step tells: each one call. */
const RUNNERS_END_PAGE = 5;

/** After a pass in which an owner didn't answer, the next one starts this much later: 30 s. */
const RUNNERS_END_RETRY_MS = 30_000;

const noSuchToken = (): HttpError =>
  new HttpError({
    status: 404,
    type: "no-such-token",
    message: "No such live token",
  });

/**
 * POST /tokens/:tokenId/runners {ownerId, runnerId, name}: computer `runnerId` of `ownerId` is collecting
 * its credential on a yes said with this token. It's this person's own full-access token, live: it's
 * kept, so the token's early end reaches the computer, and its end answered, which the computer keeps;
 * otherwise the one 404 and no computer. One synchronous stretch, so a revoke comes before it (no
 * computer) or after (it's found here).
 */
function holdRunner(
  context: Account.Context,
  tokenId: string,
  body: Credential.TokenRunnerBody,
  now: number,
): Credential.TokenRunnerHeld {
  const { entity, sql } = context;
  const token = CredentialSql.select(sql, {
    accountId: entity.accountId,
    tokenId,
  });
  if (
    entity.type !== "User" ||
    entity.revokedAt !== null ||
    entity.retiredAt !== null ||
    token === undefined ||
    token.kind !== "p" ||
    !token.full ||
    token.expiresAt === null ||
    !Credential.isLive(token, now)
  )
    throw noSuchToken();
  CredentialSql.insertTokenRunner(sql, { tokenId, ...body, at: now });
  return { endsAt: token.expiresAt };
}

/**
 * Token `tokenId` (null: every one of this person's) ends at `endsAt`, now for a revoke: its computers'
 * owners are to hear of it, queued in the caller's transaction. Nothing when it added none.
 */
function queueRunnersEnd(
  context: Account.Context,
  tokenId: string | null,
  endsAt: number,
): void {
  if (!CredentialSql.hasTokenRunners(context.sql, tokenId)) return;
  const message: CredentialActor.RunnersEndMessage = {
    type: "credential/runners-end",
    tokenId,
    endsAt,
    after: null,
    missed: false,
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_FOREGROUND,
  });
}

/**
 * The credential/runners-end message: a page of the token's computers past the cursor, each one's owner
 * told (1 each), the person's own told here. Once a token has ended, a computer's row goes as its owner
 * has heard. An owner that doesn't answer holds up nobody else: the pass goes on, and a new one starts
 * later, which meets only those left once the token has ended. A full page queues the next. Never throws.
 */
async function runnersEndStep(
  context: Account.Context,
  message: CredentialActor.RunnersEndMessage,
  now: number,
): Promise<void> {
  const { sql, entity } = context;
  const rows = CredentialSql.pageTokenRunners(
    sql,
    message.tokenId,
    message.after,
    RUNNERS_END_PAGE,
  );
  const ended = message.endsAt <= now;
  let { after, missed } = message;
  for (const row of rows) {
    after = { tokenId: row.tokenId, runnerId: row.runnerId };
    const end = {
      runnerId: row.runnerId,
      tokenId: row.tokenId,
      endsAt: message.endsAt,
    };
    try {
      if (row.ownerId === entity.accountId)
        RunnerOps.applyEnd(context, entity.accountId, end, Date.now());
      else
        await RunnerClient.ended(
          {
            AccountDomain: context.env.AccountDomain,
            token: await signService({
              keys: context.env.SERVICE_KEYS,
              purpose: "runners-end",
              aud: ["auth"],
              acting: { for: entity.accountId },
              rid: crypto.randomUUID(),
            }),
          },
          { accountId: row.ownerId },
          end,
        );
    } catch (error) {
      // An owner that's gone has no computer to end.
      if (!(error instanceof HttpError && error.status === 404)) {
        console.error(
          failureLine(
            `runners-end: an owner didn't answer ${String(row.ownerId)}`,
            error,
          ),
        );
        missed = true;
        continue;
      }
    }
    if (ended) CredentialSql.deleteTokenRunner(sql, row);
  }
  if (rows.length === RUNNERS_END_PAGE)
    queueNext(
      context,
      { ...message, after, missed },
      now,
      missed ? true : "still",
    );
  else if (missed)
    queueNext(
      context,
      { ...message, after: null, missed: false },
      Date.now() + RUNNERS_END_RETRY_MS,
      true,
    );
}

function queueNext(
  context: Account.Context,
  message: CredentialActor.RunnersEndMessage,
  scheduled: number,
  failing: true | "still",
): void {
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_FOREGROUND,
    scheduled,
    failing,
  });
}

export { holdRunner, queueRunnersEnd, runnersEndStep, RUNNERS_END_PAGE };
