// The Account stream started over, when this object's storage has gone back to a moment before
// (point-in-time recovery). Its seqs went back too, so its home would take what it numbers next for
// what it applied already, and the home still holds what was said after that moment.
//
// So the stream begins again under a higher epoch, with everything the home keeps of this account as
// it stands now: one batch, whose facts replace what the home held (repo's recovered-ops.ts). The
// agent's version goes above both this account's and the home's: the home keeps the newest
// one, and refuses a seal below it.
//
// Nothing it numbered since that moment is numbered so again (passNumbers).
//
// Two things ask for it: the recovery itself (POST /pitr/ended), and a delivery whose answer says the
// home has applied more than was ever sent (stream-ops.ts). Both ask once, however often they're
// said: the epoch they mean to leave behind is named, and one already past it is left as it is.
import { failureLine } from "@githost/lib/failure-line";
import * as CountersSql from "@githost/lib/counters-sql";
import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import type * as Account from "../account/account.ts";
import * as AgentsOps from "../agents/agents-ops.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as GatherOps from "../budget/gather-ops.ts";
import * as CapsOps from "../caps/caps-ops.ts";
import * as CodespaceActor from "../codespace/codespace-actor.ts";
import * as CodespaceSql from "../codespace/codespace-sql.ts";
import * as GoalToldOps from "../goal/goal-told-ops.ts";
import * as PlanOps from "../plan/plan-ops.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as SessionSql from "../session/session-sql.ts";
import { signService } from "../sign.ts";
import type * as Stream from "./stream.ts";
import * as StreamOps from "./stream-ops.ts";
import * as StreamSql from "./stream-sql.ts";

/** The agent's version as its home holds it; 0 where it holds none it can read (1 call). */
async function heldVersion(
  context: Account.Context,
  rid: string,
): Promise<number> {
  const { entity, env } = context;
  if (entity.type !== "Bot") return 0;
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "replication",
    aud: ["repo"],
    acting: { for: entity.accountId },
    rid,
  });
  try {
    const held = await TenantClient.agentStanding(
      { TenantDomain: env.TenantDomain, token },
      { tenantId: StreamOps.homeOf(entity) },
      entity.accountId,
    );
    return held.version;
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return 0;
    throw error;
  }
}

/** Record all the home keeps of this account, as it stands: at most 12 events. In a transaction. */
function recordStanding(
  context: Account.Context,
  held: number,
  now: number,
): void {
  const { sql, entity } = context;
  const { accountId, revokedAt, retiredAt } = entity;
  StreamOps.record(
    context,
    {
      type: "account/created",
      accountId,
      login: entity.login,
      kind: entity.type,
      ownerId: entity.ownerId,
      name: entity.name,
    },
    entity.createdAt,
  );
  if (entity.type !== "Bot") {
    PlanOps.recordLimits(context, now);
    StreamOps.record(
      context,
      {
        type: "account/caps",
        accountId,
        repositories: CapsOps.capOf(context, "repositories"),
      },
      now,
    );
    return;
  }
  const tree = AgentsSql.selectTree(sql, accountId);
  if (tree !== undefined)
    StreamOps.record(
      context,
      { type: "account/chain", accountId, chain: tree.chain },
      now,
    );
  if (revokedAt !== null)
    StreamOps.record(
      context,
      { type: "account/revoked", accountId },
      revokedAt,
    );
  if (retiredAt !== null)
    StreamOps.record(
      context,
      { type: "account/retired", accountId },
      retiredAt,
    );
  AgentsOps.bumpVersion(context, now, held);
  if (retiredAt === null) SessionOps.tellListing(context, now);
}

/** More goals than anybody set in one session since the moment gone back to. */
const GOALS_SINCE = 1_000;

/**
 * No number this object gave out before the recovery is given again: whoever has it takes the next thing
 * under it for the one they know. Its counters aren't only SQLite's, so each that anyone outside keeps is
 * raised here by hand, past `epoch`, a time in ms later than any it had. In a transaction, before anything
 * is written.
 */
function passNumbers(
  context: Account.Context,
  epoch: number,
  now: number,
): void {
  const { sql } = context;
  const { accountId, type } = context.entity;
  // Its home holds copies of the audit log's entries by number.
  CountersSql.numberPast(sql, "audit_log", epoch);
  // Its next agent's id comes from a new block.
  AgentsSql.spendBlock(sql);
  // Its owner takes where an agent runs only under a newer generation.
  if (type === "Bot") SessionSql.listPast(sql, accountId, epoch);
  // Its session isn't told a goal whose version its transcript holds already.
  SessionSql.goalPast(sql, accountId, GOALS_SINCE);
  // An organization takes what it hears of a codespace only under a newer number. Each is told again.
  CodespaceSql.numberPast(sql, epoch);
  CodespaceActor.queueTell(sql, now);
}

/**
 * Start the stream over, unless its epoch is past `after` already, and deliver it. How the delivery
 * went. Throws, with nothing changed, when the home can't say which version it holds.
 */
async function startOver(
  context: Account.Context,
  after: number,
  rid: string,
): Promise<Stream.Delivered> {
  const { sql } = context;
  if (StreamSql.selectCursor(sql).epoch <= after) {
    const held = await heldVersion(context, rid);
    context.storage.transactionSync(() => {
      // After the await: another may have started it over.
      if (StreamSql.selectCursor(sql).epoch > after) return;
      const now = Date.now();
      const epoch = Math.max(now, after + 1);
      StreamSql.startEpoch(sql, epoch);
      passNumbers(context, epoch, now);
      // Taking back what a team hasn't spent ends here: its number is from before what people set since.
      GatherOps.callOff(context, now);
      recordStanding(context, held, now);
      // Its home has the goals set since that moment, which it never had now.
      GoalToldOps.askTellAgain(context);
    });
  }
  return await StreamOps.deliverNow(context, rid);
}

/** The body of POST /pitr/ended: when the recovery was made, in ms. */
function parseEnded(body: unknown): number {
  const at: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "at")
      : undefined;
  if (typeof at === "number" && Number.isSafeInteger(at) && at > 0) return at;
  throw new HttpError({
    status: 422,
    type: "invalid",
    message: "at: when the recovery was made, in ms",
  });
}

/**
 * POST /pitr/ended: this object went back to a moment before, at `at`. Its stream starts over now, or,
 * where its home can't be reached, from the queue: 503 then, and again it carries on. Asked again
 * for the same recovery, it starts nothing over twice.
 */
async function recovered(
  access: Account.ContextAccess,
  at: number,
): Promise<void> {
  const { context, rid } = access;
  const after = at - 1;
  if (StreamSql.selectCursor(context.sql).epoch <= after)
    StreamOps.askStartOver(context, after, 1, Date.now());
  let how: Stream.Delivered = "failed";
  try {
    how = await startOver(context, after, rid);
  } catch (error) {
    console.error(failureLine("stream: not started over yet", error));
  }
  if (how === "failed")
    throw new HttpError({
      status: 503,
      type: "standing-undelivered",
      message:
        "The account is recovered; what it is now hasn't reached its home yet, and we're retrying",
    });
}

/** The queued ask: again later while the home can't be reached. Never throws. */
async function startOverQueued(
  context: Account.Context,
  after: number,
  attempt: number,
): Promise<void> {
  try {
    await startOver(context, after, crypto.randomUUID());
  } catch (error) {
    console.error(
      failureLine(
        "stream: account " +
          String(context.entity.accountId) +
          " not started over yet",
        error,
      ),
    );
    StreamOps.askStartOver(context, after, attempt + 1, Date.now());
  }
}

export { parseEnded, recovered, startOverQueued };
