// audit/deliver: copies of the account's audit entries, to the Tenant each was written for
// (AuditSql.selectOut), one page for one Tenant a step: repo's audit/deliver, from an Account.
import { failureLine } from "@githost/lib/failure-line";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as TenantClient from "@githost/repo/tenant";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Account from "../account/account.ts";
import { signService } from "../sign.ts";

interface AuditDeliverMessage {
  readonly type: "audit/deliver";
  /** The failures before it, which set the wait after another. */
  readonly attempt: number;
}

type AuditMessage = AuditDeliverMessage;

const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 3_600_000;
/**
 * A Tenant that still refuses after this many retries (about a day) is let go, as replication lets
 * one go: 404, it's gone; 403, it isn't this account's home. A 403 at first is ordinary, when an
 * agent's first copies beat the stream that tells its home it was made. Kept for ever, one that
 * never takes them would hold this account's copies to every other Tenant behind it.
 */
const GIVE_UP_ATTEMPTS = 34;

/** Whether `error` is the Tenant's word that it won't keep these copies, rather than a failure. */
const isRefusal = (error: unknown): error is HttpError =>
  error instanceof HttpError && (error.status === 403 || error.status === 404);

/** Queue a delivery when a copy is waiting, unless one is queued. In the caller's transaction. */
function queue(sql: SqlStorage, at: number, attempt = 0): void {
  if (!AuditSql.drained(sql))
    QueueSql.ensure(
      sql,
      { type: "audit/deliver", attempt },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: at,
        failing: attempt > 0 ? true : undefined,
      },
    );
}

async function receiveAuditMessage(
  access: Queue.ReceiveAccess<Account.Context>,
  message: AuditMessage,
): Promise<void> {
  const { context } = access;
  const { sql, entity, env } = context;
  const copies = AuditSql.selectOut(sql, AuditSql.MAX_COPIES);
  const last = copies.at(-1);
  if (last === undefined) return;
  const { home } = last;
  try {
    const token = await signService({
      keys: env.SERVICE_KEYS,
      purpose: "audit",
      aud: ["repo"],
      acting: { for: entity.accountId },
      rid: crypto.randomUUID(),
    });
    await TenantClient.audit(
      { TenantDomain: env.TenantDomain, token },
      { tenantId: home },
      {
        origin: "a" + String(entity.accountId),
        copies: copies.map(({ seq, entry, names, signIn, reason }) => ({
          seq,
          entry,
          names,
          signIn,
          reason,
        })),
      },
    );
  } catch (error) {
    const gone = isRefusal(error) && message.attempt >= GIVE_UP_ATTEMPTS;
    console.error(
      failureLine(
        `audit/deliver a${String(entity.accountId)}: t${String(home)} ` +
          (gone
            ? "still refuses them; its copies are dropped"
            : "didn't take its copies") +
          ` (attempt ${String(message.attempt + 1)}` +
          (error instanceof HttpError
            ? `, ${String(error.status)} ${error.message})`
            : ")"),
        error,
      ),
    );
    if (!gone) {
      const wait = Math.min(
        RETRY_CAP_MS,
        RETRY_BASE_MS * 2 ** Math.min(message.attempt, 20),
      );
      queue(sql, Date.now() + wait, message.attempt + 1);
      return;
    }
  }
  context.storage.transactionSync(() => {
    AuditSql.ackOut(sql, home, last.seq);
    queue(sql, Date.now());
  });
}

const auditPolicies: Queue.Policies<AuditMessage> = {
  "audit/deliver": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "The copies wait in audit_out until the home Tenant has them, and nothing else sends them. The receiver never throws: a failed call queues its own successor with backoff. Sent twice, the Tenant keeps one.",
    // The Tenant's one call.
    cost: 1,
    rows: { read: 40, written: 7 },
  },
};

export type { AuditMessage as Message };
export { auditPolicies as policies, queue, receiveAuditMessage as receive };
