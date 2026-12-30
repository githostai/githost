// The Account Domain's Durable Object (backend-domain): one object per account, `a<accountId>`,
// users, organizations and agents alike. Its routes are routes.ts's
// ACCOUNT_ROUTES, and that table drives the edge.
//
// The edge, in order: match the route; read the caller once (a raw credential on the exchange
// routes, else claims opened with lib, addressed to auth); check it against the row's `accepts`;
// an Account never constructed answers 404 to everything but `POST /`, and writes nothing, so a
// guessed or forged id allocates no state; dispatch by the row's aspect; errors become responses;
// an unread body is drained.
//
// Interleaving: a request's awaits are the claims' open, a seal's signing, a token's hash and its
// calls out (repo's Tenant and Inbox, another Account). After each, the route re-reads what it
// writes on (initContext reassigns the entity), and its writes run in the synchronous stretch that
// follows, so no write rests on a read from before an await.
import { DurableObject } from "cloudflare:workers";
import type {
  AlarmInvocationInfo,
  DurableObjectState,
} from "@cloudflare/workers-types";
import {
  FOUND_RETRIES,
  reads,
  requestReads,
  type Reads,
} from "@githost/directory/d1";
import { TELL_STUCK_COST, tellStuck } from "@githost/directory/stuck";
import { importIssuerKeys } from "@githost/lib/claims";
import { postPitr, postPitrRestart } from "@githost/lib/pitr";
import { HttpError } from "@githost/lib/http-error";
import * as Inbound from "@githost/lib/inbound";
import { readReason } from "@githost/lib/reason";
import { errorResponse } from "../error-response.ts";
import * as AuditSignIns from "../audit/audit-sign-ins.ts";
import * as AuditSql from "@githost/lib/audit-sql";
import { type Migration, Schema } from "@githost/lib/migrate";
import * as QueueOps from "@githost/lib/queue-ops";
import * as QueueSql from "@githost/lib/queue-sql";
import type { Env } from "../cloudflare.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as RemovalDomain from "../removal/removal-domain.ts";
import * as RemovalSql from "../removal/removal-sql.ts";
import * as AgentsDomain from "../agents/agents-domain.ts";
import * as AgentsOps from "../agents/agents-ops.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as BillingOps from "../billing/billing-ops.ts";
import * as BillingSql from "../billing/billing-sql.ts";
import * as BudgetDomain from "../budget/budget-domain.ts";
import * as LineageSql from "../lineage/lineage-sql.ts";
import * as LedgerSql from "../budget/ledger-sql.ts";
import * as ClaudeDomain from "../claude/claude-domain.ts";
import * as CodespacesOps from "../codespaces/codespaces-ops.ts";
import * as ConnectorDomain from "../connector/connector-domain.ts";
import * as ConnectorSql from "../connector/connector-sql.ts";
import * as DeviceDomain from "../device/device-domain.ts";
import * as CredentialDomain from "../credential/credential-domain.ts";
import * as CredentialOps from "../credential/credential-ops.ts";
import * as CredentialSql from "../credential/credential-sql.ts";
import * as NoticeOps from "../notice/notice-ops.ts";
import * as NoticeSql from "../notice/notice-sql.ts";
import * as MachineLimitOps from "../plan/machine-limit-ops.ts";
import * as PlanOps from "../plan/plan-ops.ts";
import * as PlanSql from "../plan/plan-sql.ts";
import * as CapsDomain from "../caps/caps-domain.ts";
import * as CapsSql from "../caps/caps-sql.ts";
import type * as Deletion from "../deletion/deletion.ts";
import * as DeletionEnd from "../deletion/deletion-end.ts";
import * as DeletionAgentOps from "../deletion/deletion-agent-ops.ts";
import * as DeletionDomain from "../deletion/deletion-domain.ts";
import * as DeletionOps from "../deletion/deletion-ops.ts";
import * as DeletionSql from "../deletion/deletion-sql.ts";
import * as RateLimitDomain from "../ratelimit/ratelimit-domain.ts";
import * as RateLimitMemory from "../ratelimit/ratelimit-memory.ts";
import * as RateLimitSql from "../ratelimit/ratelimit-sql.ts";
import * as RunnerDomain from "../runner/runner-domain.ts";
import * as RunnerSql from "../runner/runner-sql.ts";
import * as RepoStandsDomain from "../repo-stands/repo-stands-domain.ts";
import * as RepoStandsSql from "../repo-stands/repo-stands-sql.ts";
import * as SessionAppsDomain from "../session-apps/session-apps-domain.ts";
import * as SessionAppsSql from "../session-apps/session-apps-sql.ts";
import * as SessionDomain from "../session/session-domain.ts";
import * as StopOps from "../stop/stop-ops.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as JoinDomain from "../join/join-domain.ts";
import * as JoinSql from "../join/join-sql.ts";
import * as CodespaceActor from "../codespace/codespace-actor.ts";
import * as CodespaceKeepOps from "../codespace/codespace-keep-ops.ts";
import * as CodespaceLastOps from "../codespace/codespace-last-ops.ts";
import * as CodespaceCredentialOps from "../codespace/codespace-credential-ops.ts";
import * as CodespaceDomain from "../codespace/codespace-domain.ts";
import * as CodespaceSql from "../codespace/codespace-sql.ts";
import * as Codespace from "../codespace/codespace.ts";
import * as LeftDomain from "../left/left-domain.ts";
import * as LeftSql from "../left/left-sql.ts";
import * as PlaceDomain from "../place/place-domain.ts";
import * as PlaceSql from "../place/place-sql.ts";
import * as WaitingStartDomain from "../waiting-start/waiting-start-domain.ts";
import * as WaitingStartSql from "../waiting-start/waiting-start-sql.ts";
import * as PortDomain from "../port/port-domain.ts";
import * as PortSql from "../port/port-sql.ts";
import * as ProposalLead from "../proposal/proposal-lead.ts";
import * as ProposalOps from "../proposal/proposal-ops.ts";
import * as ProposalSql from "../proposal/proposal-sql.ts";
import * as SessionSql from "../session/session-sql.ts";
import * as ShellRelay from "../session/shell-relay.ts";
import * as GoalDomain from "../goal/goal-domain.ts";
import * as PageDomain from "../page/page-domain.ts";
import * as AskerSql from "../goal/asker-sql.ts";
import * as GoalSql from "../goal/goal-sql.ts";
import * as PermissionSql from "../question/permission-sql.ts";
import * as QuestionDomain from "../question/question-domain.ts";
import * as QuestionSql from "../question/question-sql.ts";
import * as TimerDomain from "../timer/timer-domain.ts";
import * as TimerSql from "../timer/timer-sql.ts";
import * as StopDomain from "../stop/stop-domain.ts";
import * as StopSql from "../stop/stop-sql.ts";
import * as MachineDomain from "../machine/machine-domain.ts";
import * as MachineSql from "../machine/machine-sql.ts";
import * as TranscriptDomain from "../transcript/transcript-domain.ts";
import * as TranscriptSql from "../transcript/transcript-sql.ts";
import * as TreeDomain from "../tree/tree-domain.ts";
import * as TreeSql from "../tree/tree-sql.ts";
import * as BudgetMoneyOps from "../budget/budget-money-ops.ts";
import * as BudgetOps from "../budget/budget-ops.ts";
import * as BudgetSpendOps from "../budget/budget-spend-ops.ts";
import * as StartOverOps from "../stream/start-over-ops.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import * as StreamSql from "../stream/stream-sql.ts";
import * as UsageDomain from "../usage/usage-domain.ts";
import { matchRoute, readCaller, requireAccepted } from "../route-guard.ts";
import { ACCOUNT_ROUTES, ALARM_BUDGETS, type Route } from "../routes.ts";
import * as Account from "./account.ts";
import * as AccountActor from "./account-actor.ts";
import * as AccountOps from "./account-ops.ts";
import * as AccountSql from "./account-sql.ts";
import { meterRows } from "@githost/lib/row-meter";
import { isNamed, noteUnnamed } from "@githost/lib/object-name";
import { noteSlowWrites } from "@githost/lib/slow-writes";

/** Every aspect's migrations, in the order they apply. A new aspect adds its spread here. */
const MIGRATIONS: readonly Migration[] = [
  ...QueueSql.migrations,
  // Before any aspect whose triggers write to it.
  ...AuditSql.migrations,
  ...AccountSql.migrations,
  ...CredentialSql.migrations,
  ...RateLimitSql.migrations,
  ...StreamSql.migrations,
  ...AgentsSql.migrations,
  ...LedgerSql.migrations,
  ...RunnerSql.migrations,
  ...ConnectorSql.migrations,
  ...SessionSql.migrations,
  ...SessionSql.fromMigrations,
  ...StopSql.migrations,
  ...RepoStandsSql.migrations,
  ...GoalSql.migrations,
  ...AskerSql.migrations,
  ...TimerSql.migrations,
  ...QuestionSql.migrations,
  ...PermissionSql.migrations,
  ...TranscriptSql.migrations,
  ...MachineSql.migrations,
  ...TreeSql.migrations,
  ...PlanSql.migrations,
  ...BillingSql.migrations,
  ...NoticeSql.migrations,
  ...CapsSql.migrations,
  ...DeletionSql.migrations,
  ...PlaceSql.migrations,
  ...LeftSql.migrations,
  ...CodespaceSql.migrations,
  ...LineageSql.migrations,
  ...JoinSql.migrations,
  ...PortSql.migrations,
  ...SessionAppsSql.migrations,
  ...ProposalSql.migrations,
  ...RemovalSql.migrations,
  ...WaitingStartSql.migrations,
];

/**
 * What a person does to their computers and agents that takes them themselves
 * (AccountOps.refuseNarrowPerson), each said as the refusal's first sentence.
 */
const OWN_PRESS = {
  allow:
    "Letting someone else start agents on your computer takes you: do it from its page on githost.",
  place: "Choosing where an agent runs takes you: do it on the agent's page.",
} as const;

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** A route the port hasn't reached yet: its contract stands, its body comes. */
const notPorted = (route: Route): HttpError =>
  new HttpError({
    status: 501,
    type: "not-ported",
    message: route.method + " " + route.path + " isn't ported yet",
  });

/**
 * Whether the request's route may write the account's rows, and so change a codespace its owners are
 * still to hear of (CodespaceActor.queueTell). One that writes none can't, and reads no row for it,
 * so a route that declares no rows reads none.
 */
function mayWrite(request: Request): boolean {
  try {
    const { route } = matchRoute(
      ACCOUNT_ROUTES,
      request.method,
      new URL(request.url).pathname,
    );
    return route.rows === undefined || route.rows.written > 0;
  } catch {
    return false;
  }
}

class AccountDomain extends DurableObject<Env> {
  /** What outlives a unit of work: storage and the row. Each unit's context is a view of it. */
  context: Account.Kept | undefined;
  /** The schema, checked once per wake (lib/migrate.ts Schema). */
  readonly schema: Schema;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    noteUnnamed("Account", ctx.id);
    this.context = undefined;
    this.schema = new Schema(ctx.storage, MIGRATIONS);
  }

  override async fetch(request: Request): Promise<Response> {
    // The request is a unit of work: one Reads per database for all of it (packages/directory d1.ts).
    const directory = requestReads(this.env.directory);
    const signin = reads(this.env.signin);
    try {
      return await this.route(request, directory, signin);
    } catch (error) {
      return errorResponse(error);
    } finally {
      // First, before anything here waits: what this ended closes what it had opened.
      ShellRelay.askAll(this.ctx.storage);
      if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
      if (this.context !== undefined) {
        if (mayWrite(request))
          CodespaceActor.queueTell(this.context.sql, Date.now());
        await QueueOps.scheduleNextAlarm(this.context, Date.now());
      }
      void noteSlowWrites("Account", this.ctx);
    }
  }

  /** The actor queue's drain: one message at a time, each within what the invocation has left. */
  override async alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> {
    const context = this.kept();
    if (context === undefined) return;
    let left: number = ALARM_BUDGETS.AccountDomain - TELL_STUCK_COST;
    try {
      await QueueOps.drain<Account.Kept, AccountActor.Message>(context, {
        retrying: alarmInfo?.isRetry,
        entity: "account:" + context.selfName,
        receive: async (access, message) => {
          left -= QueueOps.charged(
            AccountActor.policies[message.type].cost,
            FOUND_RETRIES,
          );
          // Each message is a unit of work: its own Reads of each database, made as it starts.
          await AccountActor.receive(
            {
              context: this.unitOf(
                access.context,
                reads(this.env.directory),
                reads(this.env.signin),
              ),
            },
            message,
          );
        },
        policies: AccountActor.policies,
        tellStuck: (stuck) =>
          tellStuck(
            this.env.directory,
            {
              object: this.ctx.id.toString(),
              kind: "account",
              number: context.entity.accountId,
            },
            stuck,
            Date.now(),
          ),
        perMessage: FOUND_RETRIES,
        budgetLeft: () => left,
        retryAfter: (attempts, retry) =>
          Math.min(retry.baseMs * 2 ** Math.max(0, attempts - 1), retry.capMs),
      });
    } finally {
      ShellRelay.askAll(this.ctx.storage);
      CodespaceActor.queueTell(context.sql, Date.now());
      CodespaceActor.queueLook(context.sql);
      await QueueOps.scheduleNextAlarm(context, Date.now());
      if (DeletionEnd.isOver(context)) {
        DeletionEnd.logOver(context, Date.now());
        await this.empty();
      }
      void noteSlowWrites("Account", this.ctx);
    }
  }

  /**
   * A unit's view of what the Domain holds now, as it is in memory (no row read afresh), else
   * undefined: for a test that set something on the kept state and runs what follows on it.
   */
  view(directory: Reads, signin: Reads): Account.Context | undefined {
    return this.context === undefined
      ? undefined
      : this.unitOf(this.context, directory, signin);
  }

  /**
   * The Context for one unit of work if constructed, else undefined: the kept state (kept(), with
   * the row read afresh), and `directory` and `signin`, the unit's one Reads of each database.
   */
  initContext(directory: Reads, signin: Reads): Account.Context | undefined {
    const kept = this.kept();
    return kept === undefined
      ? undefined
      : this.unitOf(kept, directory, signin);
  }

  /**
   * A unit of work's context over `kept`: the row and the active stream read and set through to it,
   * so every unit sees the same, and the unit's own Reads.
   */
  unitOf(kept: Account.Kept, directory: Reads, signin: Reads): Account.Context {
    return {
      env: kept.env,
      storage: kept.storage,
      sql: kept.sql,
      selfName: kept.selfName,
      get entity() {
        return kept.entity;
      },
      set entity(entity) {
        kept.entity = entity;
      },
      get activeStream() {
        return kept.activeStream;
      },
      set activeStream(stream) {
        kept.activeStream = stream;
      },
      rate: kept.rate,
      directory,
      signin,
    };
  }

  /**
   * What the Domain keeps if constructed, else undefined. Reads the row afresh each time, so a route
   * that awaited sees what another request wrote meanwhile. A fresh object has no tables, and
   * reading none writes none. A constructed one is brought up to this code's schema once per wake,
   * before its row is first read: the row's columns are this code's (lib/migrate.ts Schema).
   */
  kept(): Account.Kept | undefined {
    const { sql } = this.ctx.storage;
    if (!this.schema.built()) return undefined;
    const entity = AccountSql.select(sql);
    if (entity === undefined) return undefined;
    if (this.context !== undefined) {
      this.context.entity = entity;
      return this.context;
    }
    this.context = {
      env: this.env,
      storage: this.ctx.storage,
      sql: this.ctx.storage.sql,
      selfName: Account.objectName(entity),
      entity,
      activeStream: undefined,
      rate: RateLimitMemory.empty(),
    };
    return this.context;
  }

  async route(
    request: Request,
    directory: Reads,
    signin: Reads,
  ): Promise<Response> {
    const url = new URL(request.url);
    const rid = request.headers.get("X-Request-Id") ?? crypto.randomUUID();
    const { route, params } = matchRoute(
      ACCOUNT_ROUTES,
      request.method,
      url.pathname,
    );
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    const caller = await readCaller(request, route, keys);
    requireAccepted(route, caller);
    const key = route.method + " " + route.path;
    if (key === "POST /")
      return await this.construct(request, rid, directory, signin);
    // Point-in-time recovery (S(api, admin)): before the object reads its own state, which may be
    // what went wrong.
    if (key === "POST /pitr")
      return await postPitr(this.ctx, request, AuditSql.waitingSince);
    if (key === "POST /pitr/restart") return postPitrRestart(this.ctx);
    const context = this.initContext(directory, signin);
    if (context === undefined) throw notFound();
    const access: Account.ContextAccess = {
      context,
      caller,
      rid,
      admitted: { onlyAsAdmin: false, reason: readReason(request.headers) },
    };
    AgentsOps.requireFreshSeal(access);
    DeletionOps.refuseWhileDeleted(access, key);
    switch (key) {
      case "POST /pitr/ended":
        BudgetSpendOps.endRuns(context);
        await StartOverOps.recovered(
          access,
          StartOverOps.parseEnded(await AccountOps.readJson(request)),
        );
        return new Response(null, { status: 204 });
      case "GET /":
        return await this.getAccount(access);
      case "PATCH /":
        return await this.patchAccount(access, request);
      case "PUT /zone":
        AccountOps.setZone(access, await AccountOps.readJson(request));
        return new Response(null, { status: 204 });
      case "DELETE /":
        return await RemovalDomain.deleteAccount(access);
      case "POST /removed":
        return await RemovalDomain.postRemoved(access, request);
      case "POST /verify":
        return await CredentialDomain.postVerify(access, request);
      case "POST /verify/front":
        return await CredentialDomain.postVerifyFront(access, request);
      case "POST /sessions":
        return await CredentialDomain.postSessions(access, request);
      case "POST /sessions/oidc":
        return await CredentialDomain.postSessionsOidc(access, request);
      case "POST /browser/code":
        return await CredentialDomain.postBrowserCode(access, request);
      case "POST /browser/sessions":
        return await CredentialDomain.postBrowserSessions(access, request);
      case "DELETE /sessions/current":
        return await CredentialDomain.deleteSessionCurrent(access);
      case "GET /web-sessions":
        return CredentialDomain.getWebSessions(
          access,
          request,
          url.searchParams,
        );
      case "DELETE /web-sessions/:id":
        return CredentialDomain.deleteWebSession(access, params["id"] ?? "");
      case "DELETE /credentials":
        return await CredentialDomain.deleteCredentials(access);
      case "GET /tokens":
        return await CredentialDomain.getTokens(access);
      case "POST /tokens":
        return await CredentialDomain.postTokens(access, request);
      case "POST /tokens/full":
        return await CredentialDomain.postTokensFull(access, request);
      case "POST /device/look":
        return await DeviceDomain.postLook(access, request);
      case "POST /device/approve":
        return await DeviceDomain.postApprove(access, request);
      case "POST /device/deny":
        return await DeviceDomain.postDeny(access, request);
      case "DELETE /tokens/:tokenId":
        return await CredentialDomain.deleteToken(
          access,
          params["tokenId"] ?? "",
        );
      case "GET /apps/:appId":
        return CredentialDomain.getApp(access, params["appId"] ?? "");
      case "GET /tokens/:tokenId/agents":
        return CredentialDomain.getTokenAgents(
          access,
          params["tokenId"] ?? "",
          url.searchParams,
        );
      case "GET /line":
        return CredentialDomain.getLine(access, url.searchParams);
      case "POST /tokens/:tokenId/runners":
        return await CredentialDomain.postTokenRunner(
          access,
          params["tokenId"] ?? "",
          request,
        );
      case "POST /tokens/:tokenId/agents":
        return await CredentialDomain.postTokenAgent(
          access,
          params["tokenId"] ?? "",
          request,
        );
      case "POST /tokens/replace":
        return await AgentsDomain.postTokensReplace(access);
      case "PUT /tokens/end":
        return await CredentialDomain.putTokensEnd(access, request);
      case "GET /tokens/ending":
        return await CredentialDomain.getTokensEnding(access);
      case "DELETE /tokens/ending/:id":
        return CredentialDomain.deleteTokensEnding(access, params["id"] ?? "");
      case "PUT /tokens/ending":
        return await CredentialDomain.putTokensEnding(access, request);
      case "POST /tokens/ending":
        return await CredentialDomain.postTokensEnding(access, request);
      case "POST /audit/sign-ins":
        return await AuditSignIns.postSignInChanges(access, request);
      case "POST /session/line":
        return await CredentialDomain.postSessionLine(access);
      case "POST /line/link":
        return await CredentialDomain.postLineLink(access, request);
      case "POST /leaked/link":
        return await CredentialDomain.postLeakedLink(access, request);
      case "POST /leaked/asked":
        return await CredentialDomain.postLeakedAsked(access, request);
      case "POST /tokens/link-stands":
        return await CredentialDomain.postLinkStands(access, request);
      case "POST /tokens/stands":
        return await CredentialDomain.postTokensStands(access, request);
      case "POST /tokens/made-with":
        return await CredentialDomain.postTokensMadeWith(access, request);
      case "POST /credential/leaked":
        return await CredentialDomain.postLeaked(access, request);
      case "POST /tokens/made-by":
        return await CredentialDomain.postTokensMadeBy(access, request, "left");
      case "POST /tokens/owner-demoted":
        return await CredentialDomain.postTokensMadeBy(
          access,
          request,
          "demoted",
        );
      case "POST /agents/member-left":
        return await AgentsDomain.postStandingLost(access, request, "left");
      case "POST /agents/owner-demoted":
        return await AgentsDomain.postStandingLost(access, request, "demoted");
      case "POST /tokens/:tokenId/rotate":
        return await CredentialDomain.postTokenRotate(
          access,
          params["tokenId"] ?? "",
          request,
        );
      case "PATCH /tokens/:tokenId":
        return await CredentialDomain.patchToken(
          access,
          params["tokenId"] ?? "",
          request,
        );
      case "POST /rate/charge":
        return await RateLimitDomain.postCharge(access, request);
      case "POST /rate/late":
        return await RateLimitDomain.postLate(access, request);
      case "POST /rate/lease":
        return await RateLimitDomain.postLease(access, request);
      case "GET /rate":
        return await RateLimitDomain.getRate(access);
      case "PUT /rate":
        return await RateLimitDomain.putRate(access, request);
      case "GET /caps":
        return await CapsDomain.getCaps(access);
      case "PUT /caps":
        return await CapsDomain.putCaps(access, request);
      case "GET /deletion":
        return await DeletionDomain.getDeletion(access);
      case "PUT /deletion":
        return await DeletionDomain.putDeletion(access);
      case "DELETE /deletion":
        return await DeletionDomain.deleteDeletion(access);
      case "PUT /agents-stopped":
        return await DeletionDomain.putAgentsStopped(access);
      case "PUT /org-stopped":
        return await DeletionDomain.putOrgStopped(access, request);
      case "PUT /org-deleted":
        return await DeletionDomain.putOrgDeleted(access, request);
      case "DELETE /org-deleted":
        return await DeletionDomain.deleteOrgDeleted(access, request);
      case "PUT /org-removed":
        return await this.goWithOrg(access, request);
      case "POST /agents":
        return await AgentsDomain.postAgents(access, request);
      case "POST /agents/by-admin":
        return await AgentsDomain.postAgentByAdmin(access, request);
      case "POST /agents/placeholders":
        return await AgentsDomain.postPlaceholders(access, request);
      case "POST /acceptance/agents":
        return await AgentsDomain.postAcceptanceAgents(access, request);
      case "GET /agents":
        return await AgentsDomain.getAgents(access, url);
      case "GET /agents/:name":
        return AgentsDomain.getAgent(access, params["name"] ?? "");
      case "GET /page":
        return await PageDomain.getPage(access, url);
      case "GET /tree":
        return await AgentsDomain.getTree(access);
      case "POST /revoke":
        return await TreeDomain.postRevoke(access, request);
      case "POST /restore":
        return await TreeDomain.postRestore(access);
      case "POST /retire":
        return await TreeDomain.postRetire(access, request);
      case "PUT /creator":
        return await TreeDomain.putCreator(access, request);
      case "POST /tree/rechain":
        return await TreeDomain.postRechain(access, request);
      case "POST /tree/below":
        return await TreeDomain.postBelow(access, request);
      case "POST /tree/children":
        return await TreeDomain.postChild(access, request);
      case "POST /tree/children/:id/reassign":
        return await TreeDomain.postReassign(
          access,
          params["id"] ?? "",
          request,
        );
      case "DELETE /tree/children/:id":
        return TreeDomain.deleteChild(access, params["id"] ?? "");
      case "POST /tree/making":
        return await TreeDomain.postMaking(access, request);
      case "DELETE /tree/making/:id":
        return TreeDomain.deleteMaking(access, params["id"] ?? "");
      case "PUT /agents/listed":
        return await AgentsDomain.putListed(access, request);
      case "GET /tree/named":
        return AgentsDomain.getNamed(access, url);
      case "GET /tree/room":
        return AgentsDomain.getRoom(access);
      case "GET /starts":
        return await AgentsDomain.getStarts(access);
      case "PUT /starts":
        return await AgentsDomain.putStarts(access, request);
      case "POST /repositories":
        return await AgentsDomain.postRepositories(access, request);
      case "POST /joins":
        return await JoinDomain.postJoins(access);
      case "GET /joins/:id":
        return await JoinDomain.getJoin(access, params["id"] ?? "");
      case "POST /joins/:id/add":
        return await JoinDomain.postAdd(access, params["id"] ?? "", request);
      case "POST /joins/:id/refuse":
        return await JoinDomain.postRefuse(access, params["id"] ?? "");
      case "POST /joins/answer":
        return await JoinDomain.postAnswer(access, request);
      case "POST /joins/:id/said":
        return await JoinDomain.postSaid(access, params["id"] ?? "", request);
      case "POST /joins/:id/collect":
        return await JoinDomain.postCollect(
          access,
          params["id"] ?? "",
          request,
        );
      case "GET /stands":
        return JoinDomain.getStands(access);
      case "GET /runners":
        return await RunnerDomain.getRunners(access);
      case "GET /runners/:id":
        return await RunnerDomain.getRunner(access, params["id"] ?? "");
      case "PATCH /runners/:id":
        return await RunnerDomain.patchRunner(
          access,
          params["id"] ?? "",
          request,
        );
      case "POST /runners/:id/update":
        return await RunnerDomain.postUpdate(access, params["id"] ?? "");
      case "PUT /runners/:id/keep-updated":
        return await RunnerDomain.putKeepUpdated(
          access,
          params["id"] ?? "",
          request,
        );
      case "DELETE /runners/:id":
        return await RunnerDomain.deleteRunner(access, params["id"] ?? "");
      case "GET /runners/:id/allowed":
        return await RunnerDomain.getAllowed(access, params["id"] ?? "");
      case "GET /runners/:id/takes/:accountId":
        return RunnerDomain.getTakes(
          access,
          params["id"] ?? "",
          params["accountId"] ?? "",
        );
      case "PUT /runners/:id/allowed/:accountId":
        AccountOps.refuseNarrowPerson(access, OWN_PRESS.allow);
        return await RunnerDomain.changeAllowed(
          access,
          params["id"] ?? "",
          params["accountId"] ?? "",
          "added",
        );
      case "DELETE /runners/:id/allowed/:accountId":
        return await RunnerDomain.changeAllowed(
          access,
          params["id"] ?? "",
          params["accountId"] ?? "",
          "removed",
        );
      case "GET /codespaces":
        return CodespaceDomain.list(access, new URL(request.url));
      case "GET /codespaces/use":
        return await CodespaceDomain.use(access, new URL(request.url));
      case "GET /codespaces/:name":
        return await CodespaceDomain.get(
          access,
          params["name"] ?? "",
          new URL(request.url),
        );
      case "POST /codespaces/tunnel":
        return await CodespaceDomain.tunnel(access, request);
      case "GET /codespaces/relay":
        return await CodespaceDomain.relay(access, request);
      case "POST /codespaces":
        return await CodespaceDomain.make(access, request);
      case "PATCH /codespaces/:name":
        return await CodespaceDomain.patch(
          access,
          params["name"] ?? "",
          request,
        );
      case "POST /codespaces/start":
      case "POST /codespaces/stop":
      case "POST /codespaces/delete":
      case "POST /codespaces/standing":
        return await CodespaceDomain.act(access, key, request);
      case "POST /codespaces/told":
        return await CodespaceDomain.postTold(access, request);
      case "POST /codespaces/credential":
        return AccountOps.json(await CodespaceCredentialOps.give(access));
      case "POST /codespaces/keep/:id": {
        const id = params["id"] ?? "";
        const said = await AccountOps.readJson(request);
        if (!(await CodespaceLastOps.answer(access, id, said)))
          CodespaceKeepOps.answer(access, id, said);
        return new Response(null, { status: 204 });
      }
      case "GET /codespaces/downloads":
        return AccountOps.json(CodespaceLastOps.list(access));
      case "GET /codespaces/downloads/:id":
        return await CodespaceLastOps.open(access, Number(params["id"]));
      case "DELETE /codespaces/downloads/:id":
        await CodespaceLastOps.remove(access, Number(params["id"]));
        return new Response(null, { status: 204 });
      case "GET /codespaces/:name/machine/:op":
        return await CodespaceDomain.machine(
          access,
          params["name"] ?? "",
          params["op"] ?? "",
          request,
        );
      case "PUT /codespaces/:name/machine/:op":
        return await CodespaceDomain.machine(
          access,
          params["name"] ?? "",
          params["op"] ?? "",
          request,
        );
      case "POST /codespaces/machine":
        return await CodespaceDomain.postMachine(access, request);
      case "POST /codespaces/start-secrets":
        return await CodespaceDomain.postStartSecrets(access, request);
      case "POST /codespaces/agent-secrets":
        return await CodespaceDomain.postAgentSecrets(access, request);
      case "POST /codespaces/org-secrets":
        return await CodespaceDomain.postOrgSecrets(access, request);
      case "POST /codespaces/save":
        return await CodespaceDomain.postSave(access, request);
      case "GET /codespaces/held/:id":
        return CodespaceDomain.held(access, params["id"] ?? "");
      case "POST /codespaces/owner-stop":
        return CodespaceDomain.ownerStop(access);
      case "POST /codespaces/opened":
        return await CodespaceDomain.postOpened(access);
      case "POST /codespaces/:id/look":
        return await CodespaceDomain.look(access, params["id"] ?? "");
      case "GET /left":
        return await LeftDomain.get(access);
      case "POST /left/reads":
        return await LeftDomain.postReads(access, request);
      case "POST /left/notices":
        return await LeftDomain.postNotice(access, request);
      case "GET /left/:id":
        return await LeftDomain.open(access, params["id"] ?? "");
      case "DELETE /left/:id":
        return await LeftDomain.remove(access, params["id"] ?? "");
      case "GET /places/:agentId":
        return await PlaceDomain.get(access, params["agentId"] ?? "");
      case "PUT /places/:agentId":
        AccountOps.refuseNarrowPerson(access, OWN_PRESS.place);
        return await PlaceDomain.put(access, params["agentId"] ?? "", request);
      case "GET /waiting-starts":
        return await WaitingStartDomain.getList(access);
      case "GET /waiting-starts/told":
        return WaitingStartDomain.getTold(access);
      case "DELETE /waiting-starts/:agentId":
        return WaitingStartDomain.remove(
          access,
          params["agentId"] ?? "",
          url.searchParams,
        );
      case "POST /ports/code":
        return await PortDomain.postCode(access, request);
      case "POST /ports/pass":
        return await PortDomain.postPass(access, request);
      case "POST /ports/check":
        return await PortDomain.postCheck(access, request);
      case "POST /ports/grant":
        return await PortDomain.postGrant(access, request);
      case "POST /runners/ended":
        return await RunnerDomain.postEnded(access, request);
      case "POST /runners/adder-gone":
        return await RunnerDomain.postAdderGone(access, request);
      case "GET /proposals":
        return AccountOps.json(ProposalOps.unfinished(access, Date.now()));
      case "POST /proposals":
        return AccountOps.json(
          ProposalOps.create(
            access,
            ProposalOps.parseAsk(await AccountOps.readJson(request)),
            Date.now(),
          ),
          201,
        );
      case "GET /proposals/:id":
        return AccountOps.json(
          ProposalOps.get(access, params["id"] ?? "", Date.now()),
        );
      case "PUT /proposals/:id":
        return AccountOps.json(
          ProposalOps.change(
            access,
            params["id"] ?? "",
            ProposalOps.parseChange(await AccountOps.readJson(request)),
            Date.now(),
          ),
        );
      case "DELETE /proposals/:id":
        ProposalOps.giveUp(access, params["id"] ?? "", Date.now());
        return AccountOps.json({});
      case "PUT /proposals/:id/plan":
        return AccountOps.json(
          ProposalOps.press(
            access,
            params["id"] ?? "",
            ProposalOps.parsePress(await AccountOps.readJson(request)),
            Date.now(),
          ),
        );
      case "POST /proposals/lead":
        return AccountOps.json(
          await ProposalLead.makeLead(
            access,
            await AccountOps.readJson(request),
            Date.now(),
          ),
        );
      case "POST /runner/verify":
        return await RunnerDomain.postVerify(access);
      case "POST /runner/leave":
        return await RunnerDomain.postLeave(access);
      case "POST /runner/next-version":
        return await RunnerDomain.postNextVersion(access, request);
      case "POST /runner/link":
        return await RunnerDomain.postLink(access, request);
      case "POST /runner/said":
        return await RunnerDomain.postSaid(access, request);
      case "POST /runner/container":
        return await RunnerDomain.postContainer(access);
      case "POST /codespaces/claim":
        return AccountOps.json(
          await CodespacesOps.claim(
            access,
            CodespacesOps.parseClaim(await AccountOps.readJson(request)),
          ),
        );
      case "POST /runner/start-secrets":
        return await RunnerDomain.postStartSecrets(access);
      case "GET /claude":
        return await ClaudeDomain.getHere(access, url.searchParams);
      case "POST /claude/spend":
        return await ClaudeDomain.postSpend(access, request, url.searchParams);
      case "GET /claude-login":
        return await ClaudeDomain.getLogin(access);
      case "POST /claude-login/standing":
        return await ClaudeDomain.postLoginStanding(access, request);
      case "POST /runners/pick":
        return await RunnerDomain.postPick(access, request);
      case "POST /session":
        return await SessionDomain.postSession(access, request);
      case "DELETE /session":
        return await SessionDomain.deleteSession(access, request);
      case "PUT /stop":
        return await SessionDomain.putStop(access, request);
      case "GET /stop/standing":
        return Response.json(StopOps.keyStanding(access));
      case "PUT /stop/tree":
        return await StopDomain.putTree(access, request);
      case "DELETE /stop/tree":
        return await StopDomain.deleteTree(access);
      case "GET /stop/tree":
        return await StopDomain.getTree(access, url);
      case "POST /stop/tree":
        return await StopDomain.postReach(access, request);
      case "POST /stop/tree/lift":
        return await StopDomain.postLift(access, request);
      case "POST /stop/told":
        return await StopDomain.postTold(access, request);
      case "DELETE /stop":
        return await SessionDomain.deleteStop(access);
      case "GET /questions":
        return await QuestionDomain.getQuestions(access);
      case "POST /questions":
        return await QuestionDomain.postQuestion(access, request);
      case "GET /questions/allowed":
        return QuestionDomain.getAllowed(access);
      case "POST /questions/use":
        return await QuestionDomain.postUse(access, request);
      case "POST /questions/:id/answer":
        return await QuestionDomain.postAnswer(
          access,
          params["id"] ?? "",
          request,
        );
      case "POST /questions/:id/take":
        return await QuestionDomain.postTake(
          access,
          params["id"] ?? "",
          request,
        );
      case "POST /questions/:id/over":
        return await QuestionDomain.postOver(
          access,
          params["id"] ?? "",
          request,
        );
      case "PUT /timers":
        return await TimerDomain.putTimers(access, request);
      case "GET /goal":
        return await GoalDomain.getGoal(access);
      case "PUT /goal":
        return await GoalDomain.putGoal(access, request);
      case "GET /goal/opens":
        return await GoalDomain.getOpens(access, url);
      case "GET /goal/history":
        return await GoalDomain.getHistory(access, url);
      case "GET /goal/told":
        return GoalDomain.told(access, false);
      case "POST /goal/told":
        return GoalDomain.told(access, true);
      case "POST /goal/claim":
        return await GoalDomain.postClaim(access, request);
      case "POST /goal/turn":
        return await GoalDomain.postTurn(access, request);
      case "POST /goal/rest":
        return await GoalDomain.postRest(access, request);
      case "POST /goal/asked":
        return await GoalDomain.postAsked(access, request);
      case "POST /goal/answered":
        return await GoalDomain.postAnswered(access, request);
      case "GET /goal/awaits":
        return GoalDomain.getAwaits(access, url);
      case "POST /goal/pull":
        return await GoalDomain.postPull(access, request);
      case "POST /goal/calls":
        return await GoalDomain.postCall(access, request);
      case "PUT /session/goal":
        return await SessionDomain.putGoal(access, request);
      case "GET /session/model":
        return await SessionDomain.getModel(access);
      case "PUT /session/model":
        return await SessionDomain.putModel(access, request);
      case "GET /session/runs-on":
        return SessionDomain.getRunsOn(access);
      case "GET /session/ran":
        return SessionDomain.getRan(access);
      case "PUT /session/role":
        return await SessionDomain.putRole(access, request);
      case "GET /machine/:op":
      case "PUT /machine/:op":
        return await SessionDomain.machine(access, params["op"] ?? "", request);
      case "GET /codespace/relay":
        return await SessionDomain.codespaceRelay(access, request);
      case "POST /machine/wake":
        return await SessionDomain.postMachineWake(access);
      case "GET /codespace":
        return await SessionDomain.getCodespace(access, url);
      case "POST /codespace/tunnel":
        return await SessionDomain.postCodespaceTunnel(access, request);
      case "POST /codespace/start":
        return await SessionDomain.postCodespaceStart(access);
      case "POST /codespace/stop":
        return await SessionDomain.postCodespaceStop(access);
      case "POST /session/wake":
        return await SessionDomain.postWake(access);
      case "GET /session":
        return SessionDomain.getSession(access);
      case "GET /session/reach":
        return SessionDomain.getReach(access);
      case "GET /session/apps":
        return await SessionAppsDomain.getApps(access);
      case "PUT /session/:id/apps":
        return await SessionAppsDomain.putApps(
          access,
          params["id"] ?? "",
          request,
        );
      case "GET /session/:id":
        return SessionDomain.getById(access, params["id"] ?? "");
      case "GET /session/list":
        return SessionDomain.getList(access, url);
      case "GET /session/token":
        return await SessionDomain.getToken(access, url);
      case "POST /session/mod":
        return await SessionDomain.postMod(access, request);
      case "POST /session/assign":
        return await SessionDomain.postAssign(access, request);
      case "POST /session/asked":
        return await SessionDomain.postAsked(access, request);
      case "POST /session/first":
        return await SessionDomain.postFirst(access, request);
      case "POST /session/program":
        return await SessionDomain.postProgram(access, request);
      case "GET /session/ends":
        return SessionDomain.getEnds(access);
      case "POST /session/limited":
        return await SessionDomain.postLimited(access, request);
      case "GET /session/start-of":
        return SessionDomain.getStartOf(access, request);
      case "POST /session/moved":
        return await SessionDomain.postMoved(access, request);
      case "POST /session/disk":
        return await SessionDomain.postDisk(access, request);
      case "POST /session/codespace":
        return await SessionDomain.postMachineState(access, request);
      case "POST /session/removed":
        return await SessionDomain.postRemoved(access, request);
      case "POST /session/back":
        return await SessionDomain.postBack(access, request);
      case "POST /session/stands":
        return await SessionDomain.postStands(access, request);
      case "POST /session/claude-saved":
        return await SessionDomain.postClaudeSaved(access, request);
      case "POST /session/limit-passed":
        return await SessionDomain.postLimitPassed(access, request);
      case "POST /session/key-given":
        return await SessionDomain.postKeyGiven(access, request);
      case "POST /session/key-declined":
        return await SessionDomain.postKeyDeclined(access, request);
      case "POST /session/runner-key":
        return await SessionDomain.postRunnerKey(access, request);
      case "POST /session/repo-stands":
        return await RepoStandsDomain.postStands(access, request);
      case "POST /remove":
        return await SessionDomain.postRemove(access, request);
      case "POST /session/wake-check":
        return await SessionDomain.postWakeCheck(access, request);
      case "POST /session/covered":
        return await SessionDomain.postCovered(access, request);
      case "POST /session/heard":
        return await SessionDomain.postHeard(access, request);
      case "PUT /session/machine-ask":
        return await SessionDomain.putMachineAsk(access, request);
      case "PUT /session/listed":
        return await SessionDomain.putListed(access, request);
      case "GET /answers":
        return await TranscriptDomain.getAnswers(access, url);
      case "GET /transcripts/:session":
        return await TranscriptDomain.getTranscript(
          access,
          params["session"] ?? "",
          url,
        );
      case "GET /transcripts/:session/whole":
        return await TranscriptDomain.getWhole(access, params["session"] ?? "");
      case "GET /transcripts/:session/changes":
        return await TranscriptDomain.getChanges(
          access,
          params["session"] ?? "",
        );
      case "PUT /transcripts/:session/changes":
        return await TranscriptDomain.putChanges(
          access,
          params["session"] ?? "",
          request,
        );
      case "GET /transcripts/:session/pictures/:sha256":
        return await TranscriptDomain.getPicture(
          access,
          params["session"] ?? "",
          params["sha256"] ?? "",
        );
      case "GET /transcripts/:session/subagents/:call":
        return await TranscriptDomain.getSubagent(
          access,
          params["session"] ?? "",
          params["call"] ?? "",
        );
      case "PUT /transcripts/:session/subagents/:call":
        return await TranscriptDomain.putSubagent(
          access,
          params["session"] ?? "",
          params["call"] ?? "",
          url,
          request,
        );
      case "PUT /transcripts/:session/pictures/:sha256":
        return await TranscriptDomain.putPicture(
          access,
          params["session"] ?? "",
          params["sha256"] ?? "",
          url,
          request,
        );
      case "DELETE /transcripts/:session":
        return await TranscriptDomain.deleteTranscript(
          access,
          params["session"] ?? "",
        );
      case "PUT /transcripts/:session":
        return await TranscriptDomain.putTranscript(
          access,
          params["session"] ?? "",
          request,
        );
      case "POST /transcripts/:session":
        return await TranscriptDomain.postTranscript(
          access,
          params["session"] ?? "",
          url,
          request,
        );
      case "POST /session/machine":
        return await MachineDomain.postBegin(access, request);
      case "POST /session/machine/back":
        return await MachineDomain.postBack(access, request);
      case "POST /session/machine/end":
        return await MachineDomain.postEnd(access, request);
      case "POST /machines/ask":
        return await MachineDomain.postAsk(access, request);
      case "GET /machines":
        return MachineDomain.getMachines(access);
      case "GET /machine-choices":
        return await MachineDomain.getChoices(access);
      case "PUT /machine-choices/:id":
        return await MachineDomain.putChoice(
          access,
          params["id"] ?? "",
          request,
        );
      case "PATCH /machines/:id":
        return await MachineDomain.patchMachine(
          access,
          params["id"] ?? "",
          request,
        );
      case "DELETE /machines/:id":
        return MachineDomain.deleteMachine(access, params["id"] ?? "");
      case "PUT /machines/:id":
        return await MachineDomain.putAnswer(
          access,
          params["id"] ?? "",
          request,
        );
      case "POST /session/usage":
        return await UsageDomain.postUsage(access, request);
      case "POST /usage/claude":
        return await UsageDomain.postClaude(access, request);
      case "GET /usage/goals":
        return UsageDomain.getGoals(access, url);
      case "GET /usage/days":
        return UsageDomain.getDays(access, url);
      case "GET /budget":
        return BudgetDomain.getBudget(access, url);
      case "GET /budget/reader":
        return await BudgetDomain.getReader(access);
      case "GET /budget/readers":
        return await BudgetDomain.getReaders(access, url);
      case "GET /budget/spare":
        return await BudgetDomain.getSpare(access);
      case "GET /budget/above":
        return await BudgetDomain.getAbove(access);
      case "GET /budget/used":
        return BudgetDomain.getUsed(access, url);
      case "POST /budget/ask":
        return await BudgetDomain.postAsk(access, request);
      case "POST /budget/below/ask":
        return await BudgetDomain.postBelowAsk(access, request);
      case "POST /budget/below/spend":
        return await BudgetDomain.postBelowSpend(access, request);
      case "POST /budget/fundable":
        return await BudgetDomain.postFundable(access, request);
      case "POST /budget/give":
        return await BudgetDomain.postGive(access, request);
      case "POST /budget/land":
        return await BudgetDomain.postLand(access, request);
      case "PUT /budget/children/:id":
        return await BudgetDomain.putChild(access, params["id"] ?? "", request);
      case "POST /budget/fund":
        return await BudgetDomain.postFund(access, request);
      case "POST /budget/above":
        return await BudgetDomain.postAbove(access, request);
      case "POST /budget/gather":
        return await BudgetDomain.postGather(access, request);
      case "POST /budget/gathered":
        return await BudgetDomain.postGathered(access, request);
      case "PUT /budget":
        return await BudgetDomain.putBudget(access, request);
      case "POST /connector/codes":
        return await ConnectorDomain.postCodes(access, request);
      case "POST /connector/token":
        return await ConnectorDomain.postToken(access, request);
      case "POST /connector/revoke":
        return await ConnectorDomain.postRevoke(access, request);
      case "GET /connector/grants":
        return ConnectorDomain.getGrants(access);
      case "DELETE /connector/grants/:id":
        return ConnectorDomain.deleteGrant(access, params["id"] ?? "");
      case "GET /site-admin":
        return AccountOps.json(
          CredentialOps.siteAdminView(
            context,
            url.searchParams.get("token"),
            Date.now(),
          ),
        );
      case "POST /site-admin/tokens":
        AccountOps.recordStandInToken(
          context,
          AccountOps.parseStandInToken(await AccountOps.readJson(request)),
          Date.now(),
        );
        return new Response(null, { status: 204 });
      case "PUT /site-admin":
        await AccountOps.putSiteAdmin(
          access,
          AccountOps.parseSiteAdminBody(await AccountOps.readJson(request)),
          Date.now(),
        );
        return AccountOps.json(AccountOps.wholeView(access));
      case "GET /plan/usage":
        return AccountOps.json(await PlanOps.usageView(access));
      case "GET /machines/limit":
        return AccountOps.json(await MachineLimitOps.now(access));
      case "PUT /plan":
        return AccountOps.json(
          await PlanOps.setPlan(
            access,
            PlanOps.parseChange(await AccountOps.readJson(request), Date.now()),
          ),
        );
      case "GET /billing":
        return AccountOps.json(await BillingOps.view(access));
      case "POST /billing/checkout":
        return AccountOps.json(
          await BillingOps.startCheckout(
            access,
            BillingOps.parseCheckout(await AccountOps.readJson(request)),
          ),
          201,
        );
      case "POST /billing/portal":
        return AccountOps.json(
          await BillingOps.startPortal(
            access,
            BillingOps.parsePortal(await AccountOps.readJson(request)),
          ),
          201,
        );
      case "POST /billing/stripe":
        return AccountOps.json(
          BillingOps.acceptEvent(
            context,
            BillingOps.parsePointer(await AccountOps.readJson(request)),
          ),
        );
      case "GET /notice":
        return AccountOps.json(await NoticeOps.current(access));
      case "GET /notices":
        return AccountOps.json(await NoticeOps.list(access, url));
      case "POST /notices/usage": {
        // The payer's own crossing only: its Tenant's id is its account's.
        const body = await AccountOps.readJson(request);
        if (
          !Inbound.isUsageNoticeMessage(body) ||
          body.tenantId !== context.entity.accountId
        )
          throw new HttpError({
            status: 422,
            type: "invalid",
            message: "a usage notice of this account's own Tenant",
          });
        NoticeOps.usage(context, body, Date.now());
        return new Response(null, { status: 204 });
      }
      case "POST /notices/codespace-save": {
        const body = Codespace.saveNoticeOf(await AccountOps.readJson(request));
        if (body === undefined)
          throw new HttpError({
            status: 422,
            type: "invalid",
            message: "a codespace's save, as auth tells it",
          });
        NoticeOps.codespaceSave(context, body, Date.now());
        return new Response(null, { status: 204 });
      }
      case "GET /whoami":
        return this.whoAmI(access);
      default:
        throw notPorted(route);
    }
  }

  /**
   * Construct the account (auth's create, after the directory claim): its Tenant and Inbox first,
   * then its row. The object's own name must be the body's id's, so a body can't construct one
   * account under another's name.
   */
  async construct(
    request: Request,
    rid: string,
    directory: Reads,
    signin: Reads,
  ): Promise<Response> {
    if (this.kept() !== undefined) throw exists();
    const body = AccountOps.parseCreateBody(await AccountOps.readJson(request));
    if (!isNamed(this.env.AccountDomain, this.ctx.id, Account.objectName(body)))
      throw new HttpError({
        status: 400,
        type: "wrong-account",
        message: "accountId isn't this object's",
      });
    await AccountOps.constructExternal({ env: this.env }, body, rid);
    // After the awaits: a concurrent construction may have won.
    if (this.kept() !== undefined) throw exists();
    this.schema.build();
    const now = Date.now();
    const entity = AccountSql.insert(
      this.ctx.storage.sql,
      AccountOps.newAccount(body, now),
    );
    const context = this.initContext(directory, signin);
    if (context === undefined)
      throw new HttpError({
        status: 500,
        message: "The row just written is gone",
      });
    // The row and its facts commit together; what an agent's given is made with it, at version 0.
    StreamOps.record(
      context,
      {
        type: "account/created",
        accountId: entity.accountId,
        login: entity.login,
        kind: entity.type,
        ownerId: entity.ownerId,
        name: entity.name,
        // A placeholder's identity's: what its owner's lists show.
        ...(entity.createdAt === now ? {} : { createdAt: entity.createdAt }),
      },
      now,
    );
    // A payer's limits follow, so its Tenant admits against them from the first push.
    PlanOps.recordLimits(context, now);
    // A person's making begins their audit log, so whether they were ever used can be told from it
    // (removal-ops.ts).
    if (body.type === "User")
      AuditActs.act(
        context,
        {
          actor: {
            by: {
              kind: "account",
              id: body.madeBy ?? entity.accountId,
              owner: null,
              chain: [],
            },
            through: null,
            login: null,
          },
          now,
          admin: body.madeBy !== undefined,
        },
        () => {
          const on = { kind: "account", id: entity.accountId } as const;
          AuditSql.entry(context.sql, {
            what: "account",
            who: on,
            on,
            before: null,
            after: { revokedAt: null, retiredAt: null },
          });
        },
      );
    if (body.type === "Bot") {
      // Made, with what it may start, in its audit log as its creator's (known here by id: their
      // object's call, the creator's own act). A placeholder's, as whoever made it, at the time it
      // really was: its `createdAt` is its identity's, shown only.
      const creator = body.creatorId;
      const placeholder = body.placeholder;
      AuditActs.act(
        context,
        {
          actor: {
            by: {
              kind: "account",
              id: placeholder?.by ?? creator,
              owner: null,
              chain: [],
            },
            through: null,
            login: null,
          },
          now,
        },
        () => {
          const agent = entity.accountId;
          AuditSql.entry(context.sql, {
            what: "agent",
            who: { kind: "account", id: agent },
            on: { kind: "agent", id: agent },
            before: null,
            after: {
              owner: entity.ownerId,
              creator,
              chain: body.chain,
              revokedAt: null,
              retiredAt: entity.retiredAt,
              ...(placeholder === undefined
                ? {}
                : { placeholder: true, shownCreatedAt: entity.createdAt }),
            },
          });
          const { given, mayStart, models, effort } = body;
          AgentsOps.construct(
            context,
            { mayStart, models, effort },
            given,
            now,
          );
        },
      );
      AgentsSql.insertTree(context.sql, entity.accountId, {
        creatorId: body.creatorId,
        chain: body.chain,
      });
      BudgetMoneyOps.construct(
        context,
        {
          amount: body.budget ?? null,
          by: body.creatorId,
          budgetId: body.budgetId ?? null,
        },
        now,
      );
      // Its home keeps its chain: who may read its pages there is auth's tree, not a caller's word.
      StreamOps.record(
        context,
        {
          type: "account/chain",
          accountId: entity.accountId,
          chain: body.chain,
        },
        now,
      );
      // A placeholder is retired from the start: its home hears so, and never assigns it or asks it
      // anything (its roles leave it out).
      if (entity.placeholder)
        StreamOps.record(
          context,
          { type: "account/retired", accountId: entity.accountId },
          now,
        );
    }
    // Delivered now; if the home Tenant doesn't take it, it's queued. Until it arrives, repo
    // refuses the agent (no-grant), so a late delivery fails closed.
    await StreamOps.deliverNow(context, rid);
    return AccountOps.json(entity, 201);
  }

  /**
   * Everything to itself, its person owner and an administrator; the public view to anyone else.
   */
  async getAccount(access: Account.ContextAccess): Promise<Response> {
    const full = await AccountOps.readsWhole(access);
    const context = this.initContext(
      access.context.directory,
      access.context.signin,
    );
    if (context === undefined) throw notFound();
    return AccountOps.json(
      full
        ? AccountOps.wholeView(access)
        : AccountOps.publicView(context.entity),
    );
  }

  /**
   * The account itself changes its profile. An agent's is its bio alone, what it's for, by whoever
   * may say that (SessionOps.requireMayDescribe). Its name isn't changed here: one can pass for
   * somebody else's.
   */
  async patchAccount(
    access: Account.ContextAccess,
    request: Request,
  ): Promise<Response> {
    if (access.context.entity.type !== "Bot")
      await AccountOps.requireProfileEditor(access);
    else await SessionOps.requireMayDescribe(access);
    const change = AccountOps.parseProfileChange(
      await AccountOps.readJson(request),
    );
    if (access.context.entity.type === "Bot" && change.name !== undefined)
      throw new HttpError({
        status: 422,
        type: "invalid",
        message: "An agent's name can't be changed here. Its bio can",
      });
    await AccountOps.requireNoKey(
      access.context.env,
      { now: change.bio, was: access.context.entity.bio },
      AuditActs.actorOf(access),
    );
    const context = this.initContext(
      access.context.directory,
      access.context.signin,
    );
    if (context === undefined) throw notFound();
    const entity = AccountOps.setProfile(context, change);
    await StreamOps.deliverNow(context, access.rid);
    return AccountOps.json(entity);
  }

  /** PUT /org-removed: an organization's agent goes for good with it (deletion-agent-ops.ts), all it holds here too. */
  async goWithOrg(
    access: Account.ContextAccess,
    request: Request,
  ): Promise<Response> {
    const over = await DeletionAgentOps.go(
      access,
      DeletionAgentOps.parseAgentRemoved(await AccountOps.readJson(request)),
      Date.now(),
    );
    if (over) await this.empty();
    const answer: Deletion.AgentRemovedAnswer = {
      answer: over ? "gone" : "going",
    };
    return AccountOps.json(answer);
  }

  /** Nothing left here, its alarm too: an account removed for good with its organization, or the organization itself. */
  private async empty(): Promise<void> {
    this.context = undefined;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    QueueSql.forget(this.ctx.storage.sql);
    this.schema.forget();
  }

  /** The caller's own account, session and budget: itself only. */
  async whoAmI(access: Account.ContextAccess): Promise<Response> {
    AccountOps.requireSelf(access);
    const { context } = access;
    const answer: Account.WhoAmI = {
      account: context.entity,
      session: SessionOps.currentSession(context),
      budget:
        context.entity.type === "Bot"
          ? await BudgetOps.askShownState(context, access.rid)
          : null,
      starts:
        context.entity.type === "Bot"
          ? AgentsOps.startsOf(context.sql, context.entity.accountId)
          : null,
    };
    return AccountOps.json(answer);
  }
}

const exists = (): HttpError =>
  new HttpError({
    status: 409,
    type: "constructed",
    message: "This account is already constructed",
  });

// Rows read and written per invocation, on a counting serve (lib/row-meter.ts).
meterRows(AccountDomain);

export { AccountDomain, MIGRATIONS };
