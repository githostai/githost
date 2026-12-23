// An organization's agent removed for good with it (githost/githost#862), told by the organization's Account
// (deletion-end.ts). It isn't retired as a person retires one: nothing of its is handed to whoever made it, and
// nobody hears of it. Everything it might be handed on to goes as well.
//
// In order, each safe to ask for again:
//   its own organization's Tenant says that this deletion is over (1);
//   its Inbox goes (1), before its Account says it's retired, since a retired agent's Inbox passes what it
//     hadn't heard on to whoever the agent answers to;
//   it's retired, by nobody, which frees its name at its owner; its machine at githost is forgotten, with what
//     was only there; and its conversations are let go of, their objects in R2 by the queue that lets any go
//     (transcript-ops.ts retain);
//   and once it owes nobody anything, its object empties itself (account-domain.ts), and it answers `gone`.
// What it wrote in other people's repositories stays, under its name, which the directory keeps.
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import * as QueueSql from "@githost/lib/queue-sql";
import * as InboxClient from "@githost/repo/inbox";
import * as TenantClient from "@githost/repo/tenant";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AgentsOps from "../agents/agents-ops.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as LeftOps from "../left/left-ops.ts";
import { signService } from "../sign.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import * as StreamSql from "../stream/stream-sql.ts";
import * as TranscriptOps from "../transcript/transcript-ops.ts";
import * as TreeOps from "../tree/tree-ops.ts";
import type * as Deletion from "./deletion.ts";

/** Conversations let go of at each asking. */
const CONVERSATIONS = 500;
/**
 * Queued work the agent stays for, since only it can do it: its owner's list and the directory's name for it, the
 * computers its tokens added, and its machine at githost. Its home's news and its audit log are asked of their own
 * tables. The rest of its queue is about sessions, goals and timers it won't have, and goes with it.
 */
const STAYS_FOR = [
  "tree/step",
  "credential/runners-end",
  "left/forget",
] as const;

const purposeFor = (
  access: Account.ContextAccess,
  purpose: string,
  acting: number,
): Promise<string> =>
  signService({
    keys: access.context.env.SERVICE_KEYS,
    purpose,
    aud: ["repo"],
    acting: { for: acting },
    rid: access.rid,
  });

/** The deletion the organization's Tenant says it's under; null for none, or no Tenant to say so (1). */
async function markOf(
  access: Account.ContextAccess,
  org: number,
): Promise<{ readonly at: number; readonly until: number } | null> {
  try {
    const { deletion } = await TenantClient.removal(
      {
        TenantDomain: access.context.env.TenantDomain,
        token: await purposeFor(access, "org-removed", org),
      },
      { tenantId: org },
    );
    return deletion;
  } catch (error) {
    // Passed on, a 404 of the Tenant's would say that this agent is gone.
    if (error instanceof HttpError && error.status === 404) return null;
    throw error;
  }
}

/** 409 unless the organization's own Tenant says that the deletion at `at` stands, and is over (1). */
async function requireOver(
  access: Account.ContextAccess,
  org: number,
  at: number,
  now: number,
): Promise<void> {
  const deletion = await markOf(access, org);
  if (deletion !== null && deletion.at === at && now >= deletion.until) return;
  throw new HttpError({
    status: 409,
    type: "conflict",
    message: "the organization's time to be restored isn't over",
  });
}

/**
 * PUT /org-removed, at an organization's agent: one step of its going, and whether it owes nobody anything now, so
 * that its object may empty itself. At most three calls.
 */
async function go(
  access: Account.ContextAccess,
  told: Deletion.AgentRemoved,
  now: number,
): Promise<boolean> {
  const org = TreeOps.orgCalling(access, "org-removed");
  await requireOver(access, org, told.at, now);
  const { context } = access;
  const { accountId } = context.entity;
  // The deletion stops and revokes each agent, and comes back to one that hasn't answered it.
  if (context.entity.revokedAt === null && context.entity.retiredAt === null)
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: "the organization's deletion hasn't stopped this agent yet",
    });
  await InboxClient.delete(
    {
      InboxDomain: context.env.InboxDomain,
      token: await purposeFor(access, "delete", accountId),
    },
    { accountId },
  );
  if (context.entity.retiredAt === null)
    AuditActs.act(
      context,
      {
        actor: Audit.NOBODY,
        now,
        from: { act: null, why: "organization-over" },
      },
      () => {
        AccountOps.endAccountIn(context, { retiredAt: now }, now);
        StreamOps.record(context, { type: "account/retired", accountId }, now);
        AgentsOps.bumpVersion(context, now);
        TreeOps.queueListed(context, now);
        if (told.machine !== null) LeftOps.queueForget(context, told.machine);
      },
    );
  await StreamOps.deliverNow(context, access.rid);
  const talk = TranscriptOps.letGo(context, CONVERSATIONS, now);
  return !talk && owesNothing(context);
}

/** Its home has heard all it said and has its audit log, and nothing it stays for is queued. */
function owesNothing({ sql }: Account.Context): boolean {
  const { acked, lastSeq } = StreamSql.selectCursor(sql);
  return (
    acked >= lastSeq &&
    AuditSql.drained(sql) &&
    !STAYS_FOR.some((type) => QueueSql.pending(sql, type))
  );
}

/** `PUT /org-removed`'s body. */
function parseAgentRemoved(body: unknown): Deletion.AgentRemoved {
  const at: unknown = Reflect.get(Object(body), "at");
  const machine: unknown = Reflect.get(Object(body), "machine");
  if (
    typeof at !== "number" ||
    !(machine === null || typeof machine === "string")
  )
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "org-removed takes {at, machine}",
    });
  return { at, machine };
}

export { CONVERSATIONS, go, parseAgentRemoved };
