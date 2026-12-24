// Removing a person nobody ever used (githost#320): an account made at a mistyped login, say. A site
// administrator's, on a full credential. Its login can be claimed again; its id never is.
//
// The account is marked first (revoked, with a Removal row), in the transaction that finds it was
// never used, and from there no session or token can be opened for it. The rest is one step at a
// time, each safe to run again, and all of it owed from this object's queue: the request runs the
// steps too, so it answers with what became of it, and the queue finishes what a failure left.
//   directory    what it holds elsewhere (its home Tenant, 1), then the directory's conditional delete
//                (1). Holding anything, it's given back: the mark comes off, and nothing else changed.
//   signin       its identities, sign-in link and used invitation (1).
//   record       the administrator's own audit log (their Account, 1).
//   invitations  those waiting for it, withdrawn at whoever sent them (its home, 1, and 1 each); then
//                its ways to sign in once more (1), for a sign-up that was still linking one.
//
// "Never used" is proved, not inferred: every way of opening a session or making a token writes an
// entry in the audit log, which can't be changed, so a log that begins with the account being made and
// holds nothing but what administrators did to it since is one nobody signed in to. An account whose
// making isn't logged (from before it was) can't be told either way, so it's refused, and so is one taken
// back to an earlier moment, whose log went back with it.
import { failureLine } from "@githost/lib/failure-line";
import * as AuditSql from "@githost/lib/audit-sql";
import type * as Audit from "@githost/lib/audit";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import {
  removeUnusedPerson,
  type AccountHeld,
} from "@githost/directory/accounts";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import * as TenantClient from "@githost/repo/tenant";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AccountSql from "../account/account-sql.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import { signService } from "../sign.ts";
import * as SignInOps from "../signin/signin-ops.ts";
import * as StreamSql from "../stream/stream-sql.ts";
import * as TreeSql from "../tree/tree-sql.ts";
import * as RemovalClient from "./removal-client.ts";
import * as RemovalSql from "./removal-sql.ts";
import type * as Removal from "./removal.ts";

/** The queue's step, for the removal that `act` began. */
interface RemovalMessage {
  readonly type: "removal/step";
  readonly act: string;
  /** The failures in a row before it, which set the wait after another. */
  readonly attempt: number;
}

/** How long the request has before the queue takes the steps over, and a sign-up under way to finish. */
const REQUEST_MS = 60_000;
const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 3_600_000;
/** Invitations withdrawn in one step. */
const WITHDRAWN_AT_ONCE = 8;
/** A Tenant that won't have an invitation withdrawn after this many tries (about a day) is left with it. */
const GIVE_UP_ATTEMPTS = 34;
/** The most subrequests one step makes: the home, an invitation each, then sign-in. */
const STEP_COST = 2 + WITHDRAWN_AT_ONCE;
/** Entries read back to tell whether it was used: an unused account has a few. */
const LOG_READ = 50;

const refused = (message: string): HttpError =>
  new HttpError({ status: 422, type: "account_in_use", message });

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

const CANT_TELL =
  "githost can't tell whether this account was ever used, and removes only one nobody has used. Revoking it ends its access.";

/** Why this account can't be shown never to have been used, or undefined when it can. */
function useOf(context: Account.Context): string | undefined {
  const { sql, entity } = context;
  // Its storage went back to an earlier moment (start-over-ops.ts), and its log with it.
  if (StreamSql.selectCursor(sql).epoch > 0) return CANT_TELL;
  const log = AuditSql.selectAfter(sql, 0, LOG_READ);
  const [first] = log;
  const own = ({ entry }: AuditSql.Row): boolean =>
    entry.what === "account" && Number(entry.on.id) === entity.accountId;
  // Made, here: the one entry of the account's own with nothing before it.
  if (first === undefined || !own(first) || first.entry.before !== null)
    return CANT_TELL;
  if (log.length === LOG_READ) return CANT_TELL;
  if (!log.every(own) || RemovalSql.holdsCredential(sql, entity.accountId))
    return "This account has been used, and githost removes only one nobody has used. Revoking it ends its access.";
  return undefined;
}

/** What the directory says it holds, as a refusal. */
function heldRefusal(held: AccountHeld): HttpError {
  const has = [
    held.repos ? "repositories" : "",
    held.agents ? "agents" : "",
    held.projects ? "Projects" : "",
    held.organizations ? "organizations" : "",
    held.siteAdmin ? "a site administrator's access" : "",
  ].filter((what) => what !== "");
  return refused(
    "This account has " +
      has.join(", ") +
      ", and githost removes only one that has nothing.",
  );
}

/**
 * DELETE /: true once it's gone, false when a step failed and the queue is finishing it. A 404 for
 * anyone but a site administrator, as for a login nobody has. Bound: whether they administer (1), its
 * home (1), the directory (1), sign-in (1), their Account (1).
 */
async function remove(
  access: Account.ContextAccess,
  now: number,
): Promise<boolean> {
  AccountOps.requireNotSession(access);
  if (!(await AccountOps.letInAsAdmin(access))) throw notFound();
  AccountOps.requireFullCredential(access);
  const { context } = access;
  if (context.entity.type !== "User")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message:
        "githost removes a person's account here. An agent is retired, and an organization stays.",
    });
  const { accountId } = context.entity;
  const under = RemovalSql.select(context.sql, accountId);
  if (under?.step === "done") throw notFound();
  const act = under?.cause.act ?? mark(access, now);
  return await runNow(context, act);
}

/**
 * Mark it, in the transaction that finds it was never used: revoked, so nothing opens a session or a
 * token for it, with the whole of what's left queued. Nothing is awaited between.
 */
function mark(access: Account.ContextAccess, now: number): string {
  const { context } = access;
  return AuditActs.byCaller(access, now, () => {
    const used = useOf(context);
    if (used !== undefined) throw refused(used);
    if (context.entity.revokedAt === null)
      AccountOps.endAccountIn(context, { revokedAt: now }, now);
    const cause = AuditSql.currentCause(context.sql);
    if (cause === null) throw new Error("removal: no act in force");
    RemovalSql.insert(
      context.sql,
      context.entity.accountId,
      "directory",
      cause,
      now,
    );
    queue(context, cause.act, now + REQUEST_MS, 0);
    return cause.act;
  });
}

function queue(
  context: Account.Context,
  act: string,
  scheduled: number,
  attempt: number,
): void {
  QueueSql.enqueue<RemovalMessage>(
    context.sql,
    { type: "removal/step", act, attempt },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled,
      // An attempt is counted only where the one before it failed.
      failing: attempt > 0 ? true : undefined,
    },
  );
}

/** The request's own run, up to the invitations, which are the queue's however many there are. */
async function runNow(context: Account.Context, act: string): Promise<boolean> {
  try {
    for (;;) {
      const step = stepOf(context, act);
      // The last step is the queue's, by the message the mark left.
      if (step === undefined || step === "done" || step === "invitations")
        return true;
      await runStep(context, act, step, 0);
    }
  } catch (error) {
    // What it holds is the answer; anything else, the queue takes from where it stopped.
    if (error instanceof HttpError && error.type === "account_in_use")
      throw error;
    console.error(
      failureLine("removal: a step failed; the queue finishes it", error),
    );
    return false;
  }
}

/** Where the removal `act` began stands; undefined when it isn't under way (it was given back). */
function stepOf(
  context: Account.Context,
  act: string,
): Removal.Step | undefined {
  const { sql, entity } = context;
  const removal = RemovalSql.select(sql, entity.accountId);
  return removal?.cause.act === act ? removal.step : undefined;
}

/** removal/step: one step, and its successor while anything is owed. Never throws. */
async function step(
  context: Account.Context,
  message: RemovalMessage,
): Promise<void> {
  const { act, attempt } = message;
  const at = stepOf(context, act);
  if (at === undefined || at === "done") return;
  try {
    await runStep(context, act, at, attempt);
  } catch (error) {
    if (error instanceof HttpError && error.type === "account_in_use") return;
    console.error(
      failureLine(
        `removal/step a${String(context.entity.accountId)} ${at} (attempt ${String(attempt + 1)})`,
        error,
      ),
    );
    const wait = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** attempt);
    queue(context, act, Date.now() + wait, attempt + 1);
    return;
  }
  const next = stepOf(context, act);
  if (next === undefined || next === "done") return;
  const wait = next === "invitations" && at !== next ? REQUEST_MS : 0;
  queue(context, act, Date.now() + wait, 0);
}

/** Its ways to sign in go, by the administrator who took it away: the same act as the rest of the removal. */
async function forgetSignIn(context: Account.Context): Promise<void> {
  const { accountId } = context.entity;
  const removal = RemovalSql.select(context.sql, accountId);
  if (removal === undefined) return;
  await SignInOps.forget(context.signin, accountId, {
    ...removal.cause,
    at: Date.now(),
    from: null,
  });
}

/** One step, each safe to run again, or beside another run of itself. */
async function runStep(
  context: Account.Context,
  act: string,
  at: Exclude<Removal.Step, "done">,
  attempt: number,
): Promise<void> {
  const { accountId } = context.entity;
  switch (at) {
    case "directory":
      await leaveDirectory(context, act);
      return;
    case "signin":
      await forgetSignIn(context);
      RemovalSql.advance(context.sql, accountId, at, "record");
      return;
    case "record":
      await tellAdministrator(context);
      RemovalSql.advance(context.sql, accountId, at, "invitations");
      return;
    case "invitations":
      if (!(await withdrawInvitations(context, attempt >= GIVE_UP_ATTEMPTS)))
        return;
      await forgetSignIn(context);
      RemovalSql.advance(context.sql, accountId, at, "done");
      return;
  }
}

/** S(auth, "remove") for this account, to repo's Tenants. */
async function tenantAccess(context: Account.Context) {
  return {
    TenantDomain: context.env.TenantDomain,
    token: await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "remove",
      aud: ["repo"],
      acting: { for: context.entity.accountId },
      rid: crypto.randomUUID(),
    }),
  };
}

/**
 * What it holds is read now that it's marked: nobody can accept an invitation for it any more, so what
 * its home says of its roles stays so. The directory decides the rest as it deletes.
 */
async function leaveDirectory(
  context: Account.Context,
  act: string,
): Promise<void> {
  const { accountId } = context.entity;
  const { tenants } = await TenantClient.held(await tenantAccess(context), {
    tenantId: accountId,
  });
  const cause = RemovalSql.select(context.sql, accountId)?.cause;
  if (cause === undefined || stepOf(context, act) !== "directory") return;
  if (tenants > 0) {
    if (!giveBack(context, act)) return;
    throw refused(
      "This account has a role in an organization or a repository, and githost removes only one that has nothing.",
    );
  }
  const held = await removeUnusedPerson(
    { reads: context.directory, expected: DIRECTORY_MIGRATIONS },
    accountId,
  );
  if (held !== undefined) {
    if (!giveBack(context, act)) return;
    throw heldRefusal(held);
  }
  if (RemovalSql.select(context.sql, accountId) === undefined)
    markGone(context, cause);
  else RemovalSql.advance(context.sql, accountId, "directory", "signin");
}

/**
 * The directory has let it go, though another run of the same step gave it back meanwhile: marked
 * again, past the step that could, and what somebody opened in between ends.
 */
function markGone(context: Account.Context, cause: Audit.Cause): void {
  const now = Date.now();
  underCause(context, cause, now, () => {
    if (context.entity.revokedAt === null)
      AccountOps.endAccountIn(context, { revokedAt: now }, now);
    RemovalSql.insert(
      context.sql,
      context.entity.accountId,
      "signin",
      cause,
      now,
    );
    queue(context, cause.act, now + REQUEST_MS, 0);
  });
}

/** Run `change` in one transaction, as part of the administrator's act. */
function underCause(
  context: Account.Context,
  cause: Audit.Cause,
  now: number,
  change: () => void,
): void {
  AuditActs.act(
    context,
    {
      actor: { by: cause.by, through: cause.through, login: null },
      now,
      admin: cause.admin,
      act: cause.act,
      reason: cause.reason,
    },
    change,
  );
}

/**
 * It holds something: the mark comes off, unless an administrator had revoked it, or has since. False
 * when another run has settled it already.
 */
function giveBack(context: Account.Context, act: string): boolean {
  const { sql, entity } = context;
  const removal = RemovalSql.select(sql, entity.accountId);
  if (removal?.cause.act !== act || removal.step !== "directory") return false;
  underCause(context, removal.cause, Date.now(), () => {
    RemovalSql.remove(sql, entity.accountId);
    if (!TreeSql.selectState(sql).revokedByAdmin)
      context.entity = AccountOps.recordEnd(
        context,
        AccountSql.update(sql, {
          accountId: entity.accountId,
          revokedAt: null,
        }),
      );
  });
  return true;
}

/** The administrator's own Account hears what they removed, by the act it was done in (1). */
async function tellAdministrator(context: Account.Context): Promise<void> {
  const { accountId, login } = context.entity;
  const cause = RemovalSql.select(context.sql, accountId)?.cause;
  if (cause === undefined || cause.by === null) return;
  await RemovalClient.recordRemoved(
    {
      AccountDomain: context.env.AccountDomain,
      token: await signService({
        keys: context.env.SERVICE_KEYS,
        purpose: "removed",
        aud: ["auth"],
        acting: { for: cause.by.id },
        rid: crypto.randomUUID(),
      }),
    },
    { accountId: cause.by.id },
    { accountId, login, cause },
  );
}

/**
 * Whether none is left. Those its home still lists, withdrawn at the Tenant that sent each; `giveUp`
 * leaves what still can't be.
 */
async function withdrawInvitations(
  context: Account.Context,
  giveUp: boolean,
): Promise<boolean> {
  try {
    return await withdrawSome(context);
  } catch (error) {
    if (!giveUp) throw error;
    console.error(
      failureLine("removal: its last invitations are left waiting", error),
    );
    return true;
  }
}

async function withdrawSome(context: Account.Context): Promise<boolean> {
  const access = await tenantAccess(context);
  const { invitations } = await TenantClient.held(access, {
    tenantId: context.entity.accountId,
  });
  const now = invitations.slice(0, WITHDRAWN_AT_ONCE);
  const settled = await Promise.allSettled(
    now.map(({ tenantId, inviteId }) =>
      TenantClient.deleteInvitation(access, { tenantId }, inviteId),
    ),
  );
  for (const one of settled) if (one.status === "rejected") throw one.reason;
  return invitations.length === now.length;
}

/** At the administrator's Account: their audit log's entry, once however often it's told. */
function record(
  context: Account.Context,
  removed: Removal.Record,
  now: number,
): void {
  const { cause, accountId, login } = removed;
  const on: Audit.On = { kind: "account", id: accountId };
  if (AuditSql.lastEnded(context.sql, on, "account") !== undefined) return;
  underCause(context, cause, now, () => {
    AuditSql.entry(context.sql, {
      what: "account",
      who: { kind: "account", id: accountId },
      on,
      // The login with the id: nothing else says whose it was once the account is gone.
      before: { login },
      after: null,
    });
  });
}

export type { RemovalMessage as Message };
export { STEP_COST, giveBack, record, remove, step };
