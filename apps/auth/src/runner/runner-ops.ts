// The runner aspect's ops (docs/contributing/runners.md). At an owner's object, a
// person's or an organization's: its runners and their credentials, a credential to a runner's seal,
// and the runner an agent's session goes to.
//
// Who may: a person's runners are the person's own; an organization's are its owners' to change and
// its members' to read, which its Tenant says (whichMembers, 1). An agent holds none, and a revoked
// account changes none.
//
// A runner's credential is a token like any other (credential.ts, kind `n`): its tail names its
// owner, only its SHA-256 is kept, and it is found by that hash. Its seal is minted by the
// credential aspect (CredentialOps.sealRunner) from the row, never from the request.
//
// An agent's container is a runner too, but nobody's computer: githost makes its row at the agent's
// first start there, it has no credential, and it can't be sized or removed, since it's the agent's. The
// engine Worker speaks for it with a claim of its own, signed for each call and naming the agent
// (`container`), which becomes the runner's seal here as a credential does.
//
// Interleaving: the awaits are the Tenant's answer, a credential's hash and the seal's signing. After
// them the account row and the runner rows are read afresh, and the writes run in the synchronous
// stretch that follows.
import { HttpError } from "@githost/lib/http-error";
import type * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { isAgentId } from "@githost/directory/read";
import { ownedOrgs } from "@githost/directory/org-owners";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import * as CodespacesClaudeClient from "@githost/repo/codespaces-claude-client";
import * as TenantClient from "@githost/repo/tenant";
import * as InboxClient from "@githost/repo/inbox";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AccountSql from "../account/account-sql.ts";
import * as AgentsOps from "../agents/agents-ops.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as CapsOps from "../caps/caps-ops.ts";
import * as Credential from "../credential/credential.ts";
import * as NoticeOps from "../notice/notice-ops.ts";
import * as CredentialOps from "../credential/credential-ops.ts";
import * as Claude from "../claude/claude.ts";
import { signService } from "../sign.ts";
import * as Runner from "./runner.ts";
import type * as RunnerActor from "./runner-actor.ts";
import * as RunnerClient from "./runner-client.ts";
import * as Place from "../place/place.ts";
import * as JoinClient from "../join/join-client.ts";
import * as PlaceSql from "../place/place-sql.ts";
import * as RunnerSql from "./runner-sql.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const forbidden = (message = "Not allowed"): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message });

const noSuchRunner = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "No such runner" });

const badCredentials = (): HttpError =>
  new HttpError({ status: 401, ...Credential.BAD_CREDENTIALS });

function isCapacity(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= Runner.MAX_CAPACITY
  );
}

const CAPACITY = "capacity is 1 to " + String(Runner.MAX_CAPACITY);

/** PUT /runners/:id/capacity's body. */
function parseCapacityBody(body: unknown): Runner.Capacity {
  if (!AccountOps.isRecord(body) || !isCapacity(body.capacity))
    throw invalid(CAPACITY);
  return { capacity: body.capacity };
}

/** A runner id, as a body names one: at most this long. */
const MAX_RUNNER_ID = 128;

/** POST /runners/pick's body. */
function parsePickBody(body: unknown): Runner.PickBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { agentId, by, runner, renews, resumes } = body;
  if (!AccountOps.isId(agentId)) throw invalid("agentId: an agent's id");
  if (!AccountOps.isId(by)) throw invalid("by: the id of who starts it");
  if (
    runner !== null &&
    (typeof runner !== "string" ||
      runner === "" ||
      runner.length > MAX_RUNNER_ID)
  )
    throw invalid("runner: null or a runner's id");
  if (renews !== undefined && typeof renews !== "boolean")
    throw invalid("renews: true or false");
  if (
    resumes !== undefined &&
    resumes !== null &&
    (typeof resumes !== "string" || resumes.length > MAX_RUNNER_ID)
  )
    throw invalid("resumes: null or a runner's id");
  return {
    agentId,
    by,
    runner,
    renews: renews ?? false,
    resumes: resumes ?? null,
    ran: parseRan(body.ran),
  };
}

/** Where the agent last ran, in a pick's body. */
function parseRan(ran: unknown): Runner.LastRan | null {
  if (ran === undefined || ran === null) return null;
  if (!AccountOps.isRecord(ran)) throw invalid("ran: an object or null");
  const { runner, place } = ran;
  if (typeof runner !== "string" || runner.length > MAX_RUNNER_ID)
    throw invalid("ran.runner: a runner's id");
  if (place !== null && place !== "computer" && place !== "codespace")
    throw invalid("ran.place: computer, codespace or null");
  return { runner, place };
}

/** Who a role asks for at an organization: its owners, or any member. */
type RunnerRole = "owner" | "member";

/**
 * The person the caller is, when it may act on this account's runners as `role`: the person itself;
 * at an organization, an owner (`owner`) or any member (`member`), as its Tenant says (1 call). 403
 * otherwise, and at an agent, which holds no runners.
 */
async function requireRunnerRole(
  access: Account.ContextAccess,
  role: RunnerRole,
): Promise<number> {
  return (await requireRunnerPerson(access, role)).id;
}

/** The same, and whether they're an owner here: a person always is, of their own. */
async function requireRunnerPerson(
  access: Account.ContextAccess,
  role: RunnerRole,
): Promise<{ readonly id: number; readonly owner: boolean }> {
  const { context } = access;
  const { entity } = context;
  const principal = AccountOps.principalOf(access);
  if (entity.type === "Bot") throw forbidden("An agent holds no runners");
  if (principal === undefined || principal.kind === "agent") throw forbidden();
  // A runner's credential carries its owner's agents' session tokens: only the person itself
  // registers, sizes or removes one, never a connector acting for them (an MCP client).
  if (role === "owner" && principal.kind !== "user")
    throw forbidden("Runners are changed by a person, not a connector");
  // Nor by a fine-grained token: the runner would hold more than it does.
  if (role === "owner") AccountOps.requireFullCredential(access);
  if (entity.type === "User") {
    if (!AccountOps.isSelf(access)) throw forbidden();
    return { id: principal.id, owner: true };
  }
  const which = await standing(access, principal.id);
  if (!isAmong(which, principal.id, role)) throw forbidden();
  return { id: principal.id, owner: isAmong(which, principal.id, "owner") };
}

type Standing = Awaited<ReturnType<typeof TenantClient.membersWhich>>;

const isAmong = (which: Standing, id: number, role: RunnerRole): boolean =>
  (role === "owner" ? which.owners : which.members).includes(id);

/** Whether this organization's Tenant has them among its members, and its owners (1 call). */
async function standing(
  { context, rid }: Account.ContextAccess,
  personId: number,
): Promise<Standing> {
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "members",
    aud: ["repo"],
    acting: { for: personId },
    rid,
  });
  return await TenantClient.membersWhich(
    { TenantDomain: context.env.TenantDomain, token },
    { tenantId: context.entity.accountId },
    { ids: [personId] },
  );
}

/**
 * Whether someone who isn't here to ask may still add a computer: this account's person, or one of its
 * organization's owners whose own account is in use (2 calls at most).
 */
async function ownsNow(
  access: Account.ContextAccess,
  personId: number,
): Promise<boolean> {
  const { context, rid } = access;
  const { accountId, type } = context.entity;
  if (type === "Bot") return false;
  if (type === "User") return personId === accountId;
  if (!isAmong(await standing(access, personId), personId, "owner"))
    return false;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "join",
    aud: ["auth"],
    acting: { for: personId },
    rid,
  });
  const { stands } = await JoinClient.stands(
    { AccountDomain: context.env.AccountDomain, token },
    { accountId: personId },
  );
  return stands;
}

/** The account row as it stands now, after an await: a revoked one changes no runner. */
function requireLiveOwner(context: Account.Context): Account.Val {
  const entity = AccountSql.select(context.sql);
  if (entity === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  context.entity = entity;
  if (entity.revokedAt !== null || entity.retiredAt !== null)
    throw forbidden("The account is revoked or retired");
  return entity;
}

/** A new runner's id: 16 hex characters (its RunnerQueue is `r<id>`). */
function newRunnerId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

const tooManyRunners = (most: number): HttpError =>
  new HttpError({
    status: 422,
    type: "too_many_runners",
    message:
      "This account has " +
      String(most) +
      " runners, as many as one account may on this githost: remove one first, or ask a site " +
      "administrator to raise the limit",
  });

/** 422 when the account has as many computers as it may. */
function requireRoom(context: Account.Context): void {
  const most = CapsOps.capOf(context, "runners");
  if (RunnerSql.countLive(context.sql, context.entity.accountId) >= most)
    throw tooManyRunners(most);
}

/** GET /runners: the account's runners not removed, by name. */
async function listRunners(
  access: Account.ContextAccess,
  now: number,
): Promise<Runner.List> {
  await requireRunnerRole(access, "member");
  const { context } = access;
  const accountId = context.entity.accountId;
  const view = (runner: Runner.Val): Runner.View => Runner.viewOf(runner, now);
  return {
    runners: RunnerSql.listLive(context.sql, accountId).map(view),
    removed: RunnerSql.listRemoved(
      context.sql,
      accountId,
      now - Runner.REMOVED_SHOWN_MS,
    ).map(view),
  };
}

/**
 * GET /runners/:id: one runner not removed. Where its credential was found is for its owners, who can
 * end it: to any other member it would say where a live one may be read.
 */
async function getRunner(
  access: Account.ContextAccess,
  id: string,
): Promise<Runner.Detail> {
  const { owner } = await requireRunnerPerson(access, "member");
  const { context } = access;
  const runner = RunnerSql.select(context.sql, {
    accountId: context.entity.accountId,
    id,
  });
  if (runner === undefined || runner.revokedAt !== null) throw noSuchRunner();
  return {
    ...Runner.viewOf(runner, Date.now()),
    keyFound: owner ? RunnerSql.selectKeyFound(context.sql, runner) : null,
  };
}

/** POST /runner/link: a computer's socket opened or closed, as its RunnerQueue says. None removed since. */
function linkRunner(
  access: Account.ContextAccess,
  message: Inbound.RunnerLinkMessage,
): void {
  const { context } = access;
  const ref = { accountId: context.entity.accountId, id: message.runner };
  context.storage.transactionSync(() => {
    const before = RunnerSql.select(context.sql, ref)?.link ?? null;
    const moved = RunnerSql.link(context.sql, ref, {
      online: message.online,
      at: message.at,
    });
    // Back after it was told offline: the line its going made, if it stopped anyone, says so now.
    if (moved && message.online && before !== null && !before.open)
      QueueSql.enqueue<RunnerActor.BackMessage>(
        context.sql,
        {
          type: "runner/back",
          runnerId: message.runner,
          leftAt: before.at,
          at: message.at,
          after: 0,
        },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
  });
}

/** A runner's page, as its owner's people open it. */
function runnerPage(entity: Account.Val, id: string): string {
  return (
    (entity.type === "Organization"
      ? "/orgs/" + encodeURIComponent(entity.login)
      : "") +
    "/settings/runners/" +
    encodeURIComponent(id)
  );
}

/**
 * The runner/back message: the computer is connected again, so the line its going offline made (the
 * agents' makers' one line for incident `runner-lost:<runner>:<left at>`, auth's session-ops.ts lostFold)
 * says it's back, and leaves its people's lists: a delivery each to a page of them (NoticeOps.peoplePage),
 * the next page queued. One whose going stopped nobody made no line, and the delivery changes nothing
 * (threads-ops.ts settled). A removed computer isn't back.
 */
async function settleLost(
  context: Account.Context,
  message: RunnerActor.BackMessage,
): Promise<void> {
  const { entity, env, sql } = context;
  const runner = RunnerSql.select(sql, {
    accountId: entity.accountId,
    id: message.runnerId,
  });
  if (runner === undefined || runner.revokedAt !== null) return;
  const { recipients, next } = await NoticeOps.peoplePage(
    context,
    message.after,
  );
  const incident =
    "runner-lost:" + message.runnerId + ":" + String(message.leftAt);
  for (const recipient of recipients) {
    const token = await signService({
      keys: env.SERVICE_KEYS,
      purpose: "deliver",
      aud: ["repo"],
      acting: { for: recipient },
      rid: crypto.randomUUID(),
    });
    await InboxClient.deliver(
      { InboxDomain: env.InboxDomain, token },
      { accountId: recipient },
      {
        event: "runner-back:" + message.runnerId + ":" + String(message.at),
        repo: null,
        subject: {
          type: "AccountNotice",
          id: incident,
          title: runner.name + " is back online",
          url: runnerPage(entity, runner.id),
        },
        reason: "account",
        involved: null,
        actor: null,
        retiredMentionId: null,
        watch: null,
        state: null,
        look: false,
        settled: true,
        admin: false,
        at: message.at,
      },
    );
  }
  if (next !== null)
    QueueSql.enqueue<RunnerActor.BackMessage>(
      sql,
      { ...message, after: next },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

/** A container is its agent's: it isn't sized or removed as a computer is. */
function requireComputer(context: Account.Context, ref: Runner.Ref): void {
  if (RunnerSql.select(context.sql, ref)?.kind === "container")
    throw invalid(
      "This is the container githost runs an agent in: it's kept with its agent",
    );
}

/** PUT /runners/:id/capacity: size a runner. Its RunnerQueue is sized by its own route. */
async function setRunnerCapacity(
  access: Account.ContextAccess,
  id: string,
  body: Runner.Capacity,
): Promise<Runner.View> {
  await requireRunnerRole(access, "owner");
  const entity = requireLiveOwner(access.context);
  requireComputer(access.context, { accountId: entity.accountId, id });
  const runner = RunnerSql.setCapacity(
    access.context.sql,
    { accountId: entity.accountId, id },
    body.capacity,
  );
  if (runner === undefined) throw noSuchRunner();
  return Runner.viewOf(runner, Date.now());
}

/** DELETE /runners/:id: remove a runner; its credential stops at once. */
async function removeRunner(
  access: Account.ContextAccess,
  id: string,
  now: number,
): Promise<void> {
  await requireRunnerRole(access, "owner");
  const entity = requireLiveOwner(access.context);
  requireComputer(access.context, { accountId: entity.accountId, id });
  const runner = revokeRow(
    access.context,
    { accountId: entity.accountId, id },
    now,
    "owner",
  );
  if (runner === undefined) throw noSuchRunner();
}

/**
 * Revoke a live runner's row, and queue its RunnerQueue's revoke (runner/removed) in the same
 * transaction: every path that removes a runner comes through here, so its queue always hears of it,
 * whatever becomes of the caller that revokes the queue itself after. Undefined, and nothing queued,
 * when there's no such live runner.
 */
function revokeRow(
  context: Account.Context,
  ref: Runner.Ref,
  now: number,
  by: Runner.RevokedBy,
): Runner.Val | undefined {
  return context.storage.transactionSync(() => {
    const runner = RunnerSql.revoke(context.sql, ref, now, by);
    if (runner !== undefined) {
      RunnerSql.dropKeyFound(context.sql, ref);
      queueRemoved(context, { runnerId: runner.id });
    }
    return runner;
  });
}

/** Queue a removed runner's queue revoke, now or after `scheduled`. */
function queueRemoved(
  context: Account.Context,
  ref: { readonly runnerId: string },
  attempt?: number,
  scheduled?: number,
): void {
  const message: RunnerActor.RemovedMessage = {
    type: "runner/removed",
    runnerId: ref.runnerId,
    ...(attempt === undefined ? {} : { attempt }),
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_FOREGROUND,
    scheduled,
  });
}

/**
 * The runner/removed message: revoke the removed runner's RunnerQueue (1), on a service seal from auth
 * (`runner-removed`) acting for this account, its owner. The revoke closes the computer's socket and
 * the queue hands it nothing more; it's idempotent, so a repeat is harmless. Never throws: a queue that
 * isn't there (404) has nothing to close; anything else is tried again by a successor, with backoff
 * up to Runner.REMOVED_RETRY_CAP_MS, until the queue has it.
 */
async function closeQueue(
  context: Account.Context,
  message: RunnerActor.RemovedMessage,
): Promise<void> {
  const ref = { runnerId: message.runnerId };
  try {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "runner-removed",
      aud: ["repo"],
      acting: { for: context.entity.accountId },
      rid: crypto.randomUUID(),
    });
    await RunnerQueueClient.revoke(
      { RunnerQueueDomain: context.env.RunnerQueueDomain, token },
      ref,
    );
    return;
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) {
      console.error("runner/removed: no queue to close", error);
      return;
    }
    console.error("runner/removed: failed", error);
  }
  const attempt = message.attempt ?? 0;
  context.storage.transactionSync(() =>
    queueRemoved(
      context,
      ref,
      attempt + 1,
      Date.now() + Runner.removedRetryMs(attempt),
    ),
  );
}

/**
 * The clocks that say when someone stopped owning an organization (its Tenant's, or their own Account's)
 * and this one's may be this far apart: a computer added this soon after is taken as added before.
 */
const ADDED_CLOCKS_APART_MS = 10_000;

/**
 * runner/added-by, at an organization: `memberId` may no longer add a computer here as of `at` (they
 * left it, were made a member, or their account was revoked), so each computer they added by then is
 * removed, as DELETE /runners/:id removes one: its credential stops and its queue's revoke, which
 * closes its socket and ends the sessions on it, is queued with it. Only an owner adds a computer, so
 * none they add after owning it again is touched. At most Runner.MAX_RUNNERS rows, and no call.
 */
function endAddedBy(
  context: Account.Context,
  { memberId, at }: RunnerActor.AddedByMessage,
  now: number,
): void {
  const { entity } = context;
  if (entity.type !== "Organization") return;
  const by = at + ADDED_CLOCKS_APART_MS;
  for (const runner of RunnerSql.listLive(context.sql, entity.accountId))
    // A computer only: a container's createdBy is whoever first started its agent, and it's githost's.
    if (
      runner.kind === "local" &&
      runner.createdBy === memberId &&
      runner.createdAt <= by
    )
      revokeRow(
        context,
        { accountId: entity.accountId, id: runner.id },
        now,
        "adder",
      );
}

/** Queue runner/added-by for `memberId` as of `at`, in the caller's transaction. */
function endAddedByLater(
  context: Account.Context,
  memberId: number,
  at: number,
): void {
  const message: RunnerActor.AddedByMessage = {
    type: "runner/added-by",
    memberId,
    at,
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
  });
}

/** POST /runners/adder-gone: `memberId`, whom auth acts for, may no longer add a computer here. */
function adderGone(
  context: Account.Context,
  memberId: number,
  body: Runner.AdderGoneBody,
): void {
  if (context.entity.type !== "Organization")
    throw new HttpError({
      status: 422,
      type: "not-organization",
      message: "Only an organization's computers end with whoever added them",
    });
  context.storage.transactionSync(() =>
    endAddedByLater(context, memberId, body.at),
  );
}

/** Organizations runner/adder-gone tells a step: each one call, after the directory's page (1). */
const ADDER_GONE_PAGE = 8;

/** runner/adder-gone's subrequests at most. */
const ADDER_GONE_COST = 1 + ADDER_GONE_PAGE;

/** After a failed step, it's tried again this much later: 30 s. */
const ADDER_GONE_RETRY_MS = 30_000;

/**
 * The walk goes round once more this much later: an organization whose Tenant hadn't yet told the
 * directory its owners is missed the first time, and found once the copy has caught up. Telling one
 * twice changes nothing.
 */
const ADDER_GONE_AGAIN_MS = 3_600_000;

/**
 * A person's account was revoked at `at`: each organization they own (the directory's copy of its
 * owners) is told, a page at a time, so the computers they added there end (POST /runners/adder-gone),
 * and the walk goes round once more ADDER_GONE_AGAIN_MS later (`again`). Queued in the revoke's
 * transaction. Restoring them brings none back: they add them again.
 */
function adderGoneLater(
  context: Account.Context,
  at: number,
  { after, again }: { readonly after: number; readonly again: boolean } = {
    after: 0,
    again: false,
  },
  scheduled?: number,
): void {
  const message: RunnerActor.AdderGoneMessage = {
    type: "runner/adder-gone",
    at,
    after,
    again,
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled,
  });
}

/**
 * The runner/adder-gone message: the directory's next page of the organizations this person owns (1),
 * and each told (1 each), on a service seal from auth (`runners-adder-gone`) acting for them. One with
 * no such object (404) has nothing to end. Never throws: on any other failure the rest of the page is
 * tried again later, from the last organization told.
 */
async function adderGoneStep(
  context: Account.Context,
  { at, after, again }: RunnerActor.AdderGoneMessage,
): Promise<void> {
  const personId = context.entity.accountId;
  let told = after;
  try {
    const page = await ownedOrgs(
      context.directory,
      personId,
      after,
      ADDER_GONE_PAGE,
    );
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "runners-adder-gone",
      aud: ["auth"],
      acting: { for: personId },
      rid: crypto.randomUUID(),
    });
    for (const orgId of page.ids) {
      try {
        await RunnerClient.adderGone(
          { AccountDomain: context.env.AccountDomain, token },
          { accountId: orgId },
          { at },
        );
      } catch (error) {
        if (!(error instanceof HttpError && error.status === 404)) throw error;
      }
      told = orgId;
    }
    if (page.more)
      context.storage.transactionSync(() =>
        adderGoneLater(context, at, { after: told, again }),
      );
    else if (!again)
      context.storage.transactionSync(() =>
        adderGoneLater(
          context,
          at,
          { after: 0, again: true },
          Date.now() + ADDER_GONE_AGAIN_MS,
        ),
      );
  } catch (error) {
    console.error("runner/adder-gone: failed", personId, error);
    context.storage.transactionSync(() =>
      adderGoneLater(
        context,
        at,
        { after: told, again },
        Date.now() + ADDER_GONE_RETRY_MS,
      ),
    );
  }
}

/**
 * POST /runner/verify: a runner's credential to its seal. The credential's tail must name this
 * account, its hash a runner of this account's not removed, and the account be a person or an
 * organization not revoked; anything else is the one 401. The seal names the row's runner and this
 * account as its owner, whoever registered it.
 */
async function verifyRunner(
  access: Account.ContextAccess,
  credential: string,
  now: number,
): Promise<Runner.Verified> {
  const hash = await runnerHash(access.context, credential);
  return await sealLive(
    access,
    RunnerSql.selectByHash(access.context.sql, hash),
    now,
  );
}

/**
 * A runner credential's hash, when the credential could be one of this account's: a runner's (kind
 * `n`), of this version, its tail naming this account. The one 401 otherwise.
 */
async function runnerHash(
  context: Account.Context,
  credential: string,
): Promise<string> {
  const parsed = Credential.parse(credential);
  if (
    parsed === undefined ||
    parsed.kind !== "n" ||
    parsed.version !== Credential.VERSION ||
    parsed.accountId !== context.entity.accountId
  )
    throw badCredentials();
  return await Credential.hash(credential);
}

/**
 * POST /runner/leave: a computer removes itself (githostd's `leave`), on its credential and nothing
 * else, as no person's sign-in is asked. The credential is checked as verifyRunner checks it, and the
 * row its hash finds is revoked by that row's id in the same synchronous stretch as the lookup,
 * recording the computer itself as the remover. Only that runner ends; the owner's other runners go
 * on. Every refusal is verify's one 401, a revoked or retired owner's included, as sealLive's. The
 * runner's RunnerQueue is revoked by api after it, as after the owner's removal.
 */
async function leaveRunner(
  access: Account.ContextAccess,
  credential: string,
  now: number,
): Promise<void> {
  const { context } = access;
  const hash = await runnerHash(context, credential);
  // No await from here: the lookup and the revoke are one step.
  const runner = requireLiveRunner(
    context,
    RunnerSql.selectByHash(context.sql, hash),
  );
  if (revokeRow(context, runner, now, "self") === undefined)
    throw badCredentials();
}

/** The agent the engine's claim names, whose container is calling. */
function containerAgentOf(access: Account.ContextAccess): number {
  const { caller } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.iss !== "engine" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.acting.kind !== "for"
  )
    throw badCredentials();
  return caller.opened.claims.acting.id;
}

/**
 * POST /runner/container: the engine's claim for one agent's container to that runner's seal. The
 * engine signs one for each call it passes on, so there's no credential to keep or to leak; what the
 * container may do is the row's, read here each time.
 */
async function verifyContainer(
  access: Account.ContextAccess,
  now: number,
): Promise<Runner.Verified> {
  const { context } = access;
  return await sealLive(
    access,
    RunnerSql.selectByAgent(
      context.sql,
      context.entity.accountId,
      containerAgentOf(access),
    ),
    now,
  );
}

/**
 * `runner`, if it isn't removed and its owner, this account, is a person or an organization not
 * revoked or retired; the one 401 otherwise. Synchronous: the account row is read afresh here.
 */
function requireLiveRunner(
  context: Account.Context,
  runner: Runner.Val | undefined,
): Runner.Val {
  const entity = AccountSql.select(context.sql);
  if (
    entity === undefined ||
    entity.type === "Bot" ||
    entity.revokedAt !== null ||
    // A retired owner's runners stop with it, as its tokens do (credential-ops liveToken).
    entity.retiredAt !== null
  )
    throw badCredentials();
  context.entity = entity;
  if (
    runner === undefined ||
    runner.accountId !== entity.accountId ||
    runner.revokedAt !== null
  )
    throw badCredentials();
  return runner;
}

/** `found`'s seal, if it isn't removed and its owner is live; the one 401 otherwise. */
async function sealLive(
  access: Account.ContextAccess,
  found: Runner.Val | undefined,
  now: number,
): Promise<Runner.Verified> {
  const { context } = access;
  const runner = requireLiveRunner(context, found);
  const entity = context.entity;
  const every =
    runner.link?.open === true ? Credential.TOUCH_MS : Runner.SEEN_MS;
  if (runner.lastUsedAt === null || now - runner.lastUsedAt > every)
    RunnerSql.touch(context.sql, runner, now);
  const seal = await CredentialOps.sealRunner(context, {
    runner: runner.id,
    owner: entity.accountId,
    rid: access.rid,
    now,
  });
  return { seal, runner: runner.id, ownerId: entity.accountId };
}

/**
 * An agent's container as the one its start goes to: its row, made the first time. Synchronous, so
 * two starts find one row.
 */
function pickContainer(
  context: Account.Context,
  body: Runner.PickBody,
  now: number,
): Runner.Pick {
  const { accountId, type } = context.entity;
  if (type === "Bot") throw forbidden("An agent holds no runners");
  const runner =
    RunnerSql.selectByAgent(context.sql, accountId, body.agentId) ??
    RunnerSql.insert(context.sql, {
      accountId,
      id: newRunnerId(),
      name: Runner.CONTAINER_NAME,
      kind: "container",
      capacity: 1,
      hash: null,
      agentId: body.agentId,
      createdBy: body.by,
      createdAt: now,
    });
  return Runner.pickedOf({ runner, live: 0 }, now, {
    runnerId: runner.id,
    ownerType: type,
    name: runner.name,
  });
}

/**
 * Whether the agent's model calls would have a credential, decided as api decides each one (runner-protocol.ts
 * claude()), so a start never says yes to an agent whose first call is refused: the owner's Codespaces secret that's
 * for this agent. One call, to the owner's keys object. It not answering is said as that, never as there being none.
 */
async function credentialFor(
  access: Account.ContextAccess,
  agentId: number,
): Promise<{
  readonly has: boolean;
  readonly notChosen?: string | undefined;
}> {
  const { context, rid } = access;
  const { accountId } = context.entity;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "codespaces-claude",
    aud: ["repo"],
    acting: { for: accountId },
    rid,
  });
  let secret: Awaited<ReturnType<typeof CodespacesClaudeClient.kept>>;
  try {
    secret = await CodespacesClaudeClient.kept(
      { KeysDomain: context.env.KeysDomain, token },
      { accountId },
      { agentId },
    );
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) throw error;
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message:
        "githost couldn't check for a Claude credential for this agent, so it didn't start. Try again shortly",
    });
  }
  return { has: secret.kept, notChosen: secret.notChosen };
}

/**
 * POST /runners/pick: the runner an owned agent's session goes to, at its owner. The caller is auth
 * `session` acting for that agent, and the agent is this owner's, made and not revoked (404
 * otherwise). A named runner is answered as it stands if it's here and not removed, and `by` may start
 * agents on it (Runner.mayStartOn): a computer takes whoever registered it, those on its list, and an
 * agent of this owner's whose own session runs on it. `githost` (CONTAINER_RUNNER) is the agent's
 * own container, when this instance runs them (AGENT_CONTAINERS) and there's a Claude credential for it
 * to run on (credentialFor, 1), or a refusal saying why there's none.
 *
 * None named goes where the agent's next start does (nextPlace): on githost, its container; on a
 * computer, the one chosen, or the one its conversation is on, else the one `by`'s session runs on while
 * it has room, so helpers start beside the agent that starts them, else one of the owner's computers
 * `by` may start on (Runner.choose); or on a computer that `overflows`, which the start leaves for
 * githost if it's off or full. Nothing else sends an agent to githost, which spends its owner's money: not
 * a computer that's off, full, removed or closed to `by`. A person may still name another place for one
 * start. An agent may not, where a person chose, and may not name githost where nobody did.
 */
async function pickRunner(
  access: Account.ContextAccess,
  body: Runner.PickBody,
  now: number,
): Promise<Runner.Pick> {
  const { caller, context } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.acting.kind !== "for" ||
    caller.opened.claims.acting.id !== body.agentId
  )
    throw forbidden("A pick is for the agent the start acts for");
  const { accountId } = context.entity;
  const ownContainer = (id: string | null): boolean =>
    id !== null &&
    RunnerSql.selectByAgent(context.sql, accountId, body.agentId)?.id === id;
  const { runner } = body;
  // A renewed session names the agent's own container by its id.
  const isContained = (): boolean =>
    runner === Runner.CONTAINER_RUNNER || ownContainer(runner);
  const next = () => nextPlace(context, body.agentId, body.ran ?? null);
  const goesToGithost = (
    to: Place.Choice | typeof Place.NO_COMPUTER,
  ): boolean => to !== Place.NO_COMPUTER && Place.onGithost(to.place);
  // Asked only where the answer could be the container; a computer named runs on the Claude signed in there.
  const credential =
    Claude.containersOn(context.env.AGENT_CONTAINERS) &&
    (isContained() || (runner === null && goesToGithost(next().next)))
      ? await credentialFor(access, body.agentId)
      : undefined;
  // Everything below is read after the await.
  const agent = AgentsSql.selectOwned(context.sql, body.agentId);
  if (agent === undefined || !agent.made || agent.revokedAt !== null)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not an agent of this owner",
    });
  if (context.entity.revokedAt !== null || context.entity.retiredAt !== null)
    return { picked: false, why: "none" };
  const { holds, next: to, ran } = next();
  const contained = isContained();
  const container = credential?.has === true;
  const loads = RunnerSql.selectLoads(context.sql, accountId);
  const loadOf = (id: string | null): Runner.Load | undefined =>
    loads.find((load) => load.runner.id === id);
  // The computer a person chose, while they have it: taken off since, it's any of theirs.
  const chosen = loadOf(holds?.runner ?? null);
  // Named by its id, or by its name.
  const matches = runner === null ? [] : namedIn(loads, runner);
  // A person may name another place for one start; an agent may not.
  if (
    holds !== null &&
    body.runner !== null &&
    body.renews !== true &&
    isAgentId(body.by) &&
    !(contained
      ? Place.onGithost(holds.place)
      : Place.onComputer(holds.place) &&
        (chosen === undefined || matches.includes(chosen)))
  )
    return {
      picked: false,
      why: "not-there",
      chosen: true,
      place: holds.place,
      name: chosen?.runner.name ?? null,
    };
  // Nobody chose: an agent can't have githost's money spent on one that would go to a computer.
  if (
    holds === null &&
    contained &&
    body.renews !== true &&
    isAgentId(body.by) &&
    !goesToGithost(to)
  )
    return {
      picked: false,
      why: "not-there",
      chosen: false,
      place: to === Place.NO_COMPUTER ? null : "computer",
      name: null,
    };
  if (runner === null && to === Place.NO_COMPUTER)
    return { picked: false, why: "no-computer", chosen: holds !== null };
  if (
    contained ||
    (runner === null && to !== Place.NO_COMPUTER && to.place === "githost")
  ) {
    if (container) return pickContainer(context, body, now);
    // Its first start, with neither a computer nor a credential: nowhere yet, whichever they set up.
    return !contained &&
      holds === null &&
      ran === null &&
      credential?.notChosen === undefined
      ? { picked: false, why: "none" }
      : noContainer(context, credential);
  }
  const beside = RunnerSql.selectPlacement(
    context.sql,
    accountId,
    body.by,
  )?.runnerId;
  const listed = RunnerSql.selectAllowedRunners(
    context.sql,
    accountId,
    body.by,
  );
  const may = (load: Runner.Load): boolean =>
    Runner.mayStartOn(load.runner, body.by, (id) => listed.has(id), beside);
  const one = (load: Runner.Load): Runner.Pick =>
    may(load) ? Runner.pickedOf(load, now) : notAllowed(context, load.runner);
  if (runner !== null) {
    const [named, ...more] = matches.filter(may);
    const [other] = matches;
    // Only others' by that name: refused as any computer they aren't allowed on.
    if (named === undefined && other !== undefined)
      return notAllowed(context, other.runner);
    if (named === undefined)
      return {
        picked: false,
        why: "unknown",
        runners: loads
          .filter(may)
          .map((l) => ({ id: l.runner.id, name: l.runner.name })),
      };
    if (more.length > 0)
      return {
        picked: false,
        why: "ambiguous",
        name: runner.trim(),
        ids: [named, ...more].map((l) => l.runner.id).toSorted(),
      };
    return Runner.pickedOf(named, now);
  }
  // The computer a person chose: a start waits for it, and says so at once.
  const conversation = loadOf(body.resumes ?? null);
  const home = loadOf(beside ?? null);
  const online = (load: Runner.Load): boolean =>
    Runner.isOnline(load.runner, now);
  const allowed = loads.filter(may);
  // Another computer the starter may use that's on and has room, for one whose own is offline (githost#237).
  const elsewhere = (): Runner.Pick | undefined => {
    const other = Runner.choose(allowed, now);
    return other.picked && other.online && other.live < other.capacity
      ? { ...other, moved: "offline" }
      : undefined;
  };
  const pick = ((): Runner.Pick => {
    if (chosen !== undefined) return one(chosen);
    // The one its conversation is on, while it's there; gone, a new conversation on another goes on
    // with its role and goal sooner than this one waits for a computer that may not come back.
    if (conversation !== undefined)
      return !may(conversation) || online(conversation)
        ? one(conversation)
        : (elsewhere() ?? one(conversation));
    // Beside the agent that starts it, while that computer is on and has room.
    if (home !== undefined && online(home) && home.live < home.runner.capacity)
      return Runner.pickedOf(home, now);
    const first = loads[0];
    return allowed.length === 0 && first !== undefined
      ? notAllowed(context, first.runner)
      : Runner.choose(allowed, now);
  })();
  // On a computer or else on githost: with no computer, githost it is.
  const overflows = holds?.place === "computer-or-githost" && container;
  if (!pick.picked && pick.why === "none") {
    if (overflows) return pickContainer(context, body, now);
    // No computer either: the secret they have, not "set one".
    if (credential?.notChosen !== undefined)
      return noContainer(context, credential);
  }
  return pick.picked && overflows ? { ...pick, overflows } : pick;
}

/** What `ran` says, as this owner's record has it: which kind of runner it was, for a session that doesn't. */
function ranOn(
  context: Account.Context,
  agentId: number,
  ran: Runner.LastRan | null,
): Place.Ran | null {
  if (ran === null) return null;
  if (ran.place !== null)
    return ran.place === "codespace" ? "githost" : "computer";
  const { accountId } = context.entity;
  return RunnerSql.selectByAgent(context.sql, accountId, agentId)?.id ===
    ran.runner
    ? "githost"
    : "computer";
}

/**
 * Where an agent's next start goes, at its owner: what's chosen, where it last ran, and whether there's a
 * computer (Place.nextOf). A start's pick and GET /places/:agentId both ask here.
 */
function nextPlace(
  context: Account.Context,
  agentId: number,
  last: Runner.LastRan | null,
): {
  readonly holds: Place.Choice | null;
  readonly ran: Place.Ran | null;
  readonly next: Place.Choice | typeof Place.NO_COMPUTER;
} {
  const holds = Place.holds(PlaceSql.selectUp(context.sql, agentId));
  const ran = ranOn(context, agentId, last);
  const computers =
    RunnerSql.selectLoads(context.sql, context.entity.accountId).length > 0;
  return { holds, ran, next: Place.nextOf({ holds, ran, computers }) };
}

/**
 * The runners a start's name matches: the one with that id, else those with that name (trimmed, any
 * case). Of those, only the ones the asker may start on count: two or more are refused, saying which
 * ids to choose from.
 */
function namedIn(
  loads: readonly Runner.Load[],
  runner: string,
): readonly Runner.Load[] {
  const byId = loads.find((load) => load.runner.id === runner);
  if (byId !== undefined) return [byId];
  const name = runner.trim().toLowerCase();
  return loads.filter((load) => load.runner.name.trim().toLowerCase() === name);
}

/** A start refused in githost's container, saying why; `credential` is undefined where this instance runs none. */
function noContainer(
  context: Account.Context,
  credential: { readonly notChosen?: string | undefined } | undefined,
): Runner.Pick {
  const because =
    credential === undefined
      ? { because: "off" as const }
      : credential.notChosen === undefined
        ? { because: "no-key" as const }
        : { because: "not-chosen" as const, secret: credential.notChosen };
  return {
    picked: false,
    why: "no-container",
    ...because,
    owner: context.entity.login,
    ownerType: context.entity.type === "Organization" ? "Organization" : "User",
  };
}

/** A start refused on a computer, saying whose it is and who can allow it. */
function notAllowed(context: Account.Context, runner: Runner.Val): Runner.Pick {
  const { login, type } = context.entity;
  return {
    picked: false,
    why: "not-allowed",
    name: runner.name,
    // An organization's is whoever registered it, whose login this object doesn't hold.
    owner: type === "Organization" ? null : login,
  };
}

/** A computer of this account's, not removed; 404 otherwise, and 422 for a container. */
function requireLiveComputer(context: Account.Context, id: string): Runner.Val {
  const runner = RunnerSql.select(context.sql, {
    accountId: context.entity.accountId,
    id,
  });
  if (runner === undefined || runner.revokedAt !== null) throw noSuchRunner();
  requireComputer(context, runner);
  return runner;
}

/** GET /runners/:id/allowed: who may start agents on a computer. Its readers are the runners'. */
async function listAllowed(
  access: Account.ContextAccess,
  id: string,
): Promise<Runner.AllowedList> {
  await requireRunnerRole(access, "member");
  const runner = requireLiveComputer(access.context, id);
  return {
    createdBy: runner.createdBy,
    allowed: RunnerSql.selectAllowed(access.context.sql, runner),
  };
}

/**
 * PUT and DELETE /runners/:id/allowed/:accountId: add someone to a computer's list, or take them off.
 * Adding is only for whoever registered it, whatever their role now, since it's their machine. Taking off is theirs too, or an
 * owner's of the organization whose computer it is, since it only narrows. What someone already
 * started there goes on: a stop ends it.
 */
async function changeAllowed(
  access: Account.ContextAccess,
  id: string,
  allowedId: number,
  change: "added" | "removed",
  now: number,
): Promise<Runner.AllowedList> {
  // Whoever registered it changes it, whatever their role at an organization now: it's their machine.
  // As a person, on a full credential, as for changing a runner. An organization's owner may take
  // someone off too, since that only narrows (a second Tenant call, only then).
  const by = await requireRunnerRole(access, "member");
  if (AccountOps.principalOf(access)?.kind !== "user")
    throw forbidden("Runners are changed by a person, not a connector");
  AccountOps.requireFullCredential(access);
  const { context } = access;
  const registeredBy = requireLiveComputer(context, id).createdBy;
  if (change === "removed" && by !== registeredBy)
    await requireRunnerRole(access, "owner");
  requireLiveOwner(context);
  const runner = requireLiveComputer(context, id);
  if (change === "added" && by !== runner.createdBy)
    throw forbidden(
      "Only whoever registered a computer lets others start agents on it",
    );
  if (allowedId === runner.createdBy)
    throw invalid(
      "Whoever registered a computer may always start agents on it",
    );
  context.storage.transactionSync(() => {
    if (
      change === "added" &&
      !RunnerSql.isAllowed(context.sql, runner, allowedId) &&
      RunnerSql.countAllowed(context.sql, runner) >= Runner.MAX_ALLOWED
    )
      throw invalid(
        "A computer lets at most " +
          String(Runner.MAX_ALLOWED) +
          " others start agents on it",
      );
    RunnerSql.changeAllowed(context.sql, runner, {
      allowedId,
      change,
      changedBy: by,
      through: AgentsOps.tokenUsed(access) ?? "session",
      at: now,
    });
  });
  return {
    createdBy: runner.createdBy,
    allowed: RunnerSql.selectAllowed(context.sql, runner),
  };
}

export {
  ADDER_GONE_COST,
  adderGone,
  adderGoneLater,
  adderGoneStep,
  endAddedBy,
  endAddedByLater,
  changeAllowed,
  closeQueue,
  settleLost,
  listAllowed,
  containerAgentOf,
  credentialFor,
  getRunner,
  leaveRunner,
  listRunners,
  parseCapacityBody,
  parsePickBody,
  nextPlace,
  newRunnerId,
  ownsNow,
  requireLiveOwner,
  requireRoom,
  pickRunner,
  removeRunner,
  requireRunnerRole as requireRole,
  requireLiveComputer as requireComputer,
  setRunnerCapacity,
  verifyContainer,
  linkRunner,
  verifyRunner,
};
