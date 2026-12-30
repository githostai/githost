// The budget aspect's ops (docs/contributing/agents.md): who may read and fund an agent's
// budget, what its page says, and what its Inbox hears of it. What a budget is and how it adds up is
// ledger.ts's; asking it before a call and writing what the call cost, budget-spend-ops.ts; moving money,
// budget-money-ops.ts; saying it's running low or spent, budget-low-ops.ts.
import { failureLine } from "@githost/lib/failure-line";
import { countItems } from "@githost/lib/row-meter-part";
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as InboxClient from "@githost/repo/inbox";
import * as TenantClient from "@githost/repo/tenant";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as SessionSql from "../session/session-sql.ts";
import * as Session from "../session/session.ts";
import { signService } from "../sign.ts";
import * as StopOps from "../stop/stop-ops.ts";
import * as BudgetSpendOps from "./budget-spend-ops.ts";
import * as Budget from "./budget.ts";
import * as GatherSql from "./gather-sql.ts";
import * as Ledger from "./ledger.ts";
import * as LedgerSql from "./ledger-sql.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const notAnAgent = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not an agent" });

const forbidden = (message = "Not allowed"): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message });

/** An amount of micro-dollars a body gives: a whole number, more than 0, at most MAX_AMOUNT. */
function isAmount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= Budget.MAX_AMOUNT
  );
}

const AMOUNT =
  "a whole number of micro-dollars, more than 0, at most " +
  String(Budget.MAX_AMOUNT);

/** auth's own claim on another account's budget, acting for `as`. */
async function budgetAccess(context: Account.Context, as: number, rid: string) {
  return {
    AccountDomain: context.env.AccountDomain,
    token: await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "budget",
      aud: ["auth"],
      acting: { for: as },
      rid,
    }),
  };
}

/** Only auth's own word, acting for `id`, about its budget. */
function requireBudgetOf(access: Account.ContextAccess, id: number): void {
  const { caller } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.iss !== "auth" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.purpose !== "budget" ||
    caller.opened.claims.acting.kind !== "for" ||
    caller.opened.claims.acting.id !== id
  )
    throw forbidden("Only auth says what an agent did with a budget");
}

/** Parse a positive whole number query parameter; null when absent. */
function positiveParam(params: URLSearchParams, name: string): number | null {
  const text = params.get(name);
  if (text === null) return null;
  const value = Number(text);
  if (!/^[1-9][0-9]*$/.test(text) || !Number.isSafeInteger(value))
    throw invalid(name + ": a whole number more than 0");
  return value;
}

/** GET /budget's page: `limit` lines from before the time `before`; 0: none, only how it stands. */
function parsePage(params: URLSearchParams): {
  readonly before: number | null;
  readonly limit: number;
  readonly spentSince: number | null;
} {
  const limit =
    params.get("limit") === "0"
      ? 0
      : (positiveParam(params, "limit") ?? Budget.LEDGER_PAGE);
  if (limit > Budget.MAX_LEDGER_PAGE)
    throw invalid("limit: 0 to " + String(Budget.MAX_LEDGER_PAGE));
  return {
    before: positiveParam(params, "before"),
    limit,
    spentSince: positiveParam(params, "spent_since"),
  };
}

/** The agent's tree row: its creator and chain. */
function treeOf(context: Account.Context): AgentsSql.Tree {
  const { entity } = context;
  if (entity.type !== "Bot") throw notAnAgent();
  const tree = AgentsSql.selectTree(context.sql, entity.accountId);
  if (tree === undefined) throw notAnAgent();
  return tree;
}

/**
 * Is the caller in the agent's chain, or an owner of the organization that owns it? Its Tenant is
 * asked once (1 call): whether someone in the chain is still a member, or whether anyone else is an
 * owner. Someone in the chain who isn't a member isn't an owner either.
 */
async function isInChainOrOrgOwner(
  access: Account.ContextAccess,
  tree: AgentsSql.Tree,
): Promise<boolean> {
  const principal = AccountOps.principalOf(access);
  if (principal === undefined) return false;
  return tree.chain.includes(principal.id)
    ? await AccountOps.isChainMember(access, tree.chain)
    : await AccountOps.isOrgOwner(access);
}

/**
 * Who may read an agent's budget: the agent itself, its person owner, an
 * account in its chain (its creator and those above), or an owner of its organization, who may fund
 * it (1 call). An administrator would cost one more, so isn't asked about.
 */
async function requireBudgetReader(
  access: Account.ContextAccess,
): Promise<void> {
  const tree = treeOf(access.context);
  if (AccountOps.isSelf(access) || AccountOps.isPersonOwner(access)) return;
  if (await isInChainOrOrgOwner(access, tree)) return;
  throw forbidden();
}

/**
 * GET /budget/reader: whether the caller may read this agent's budget, by requireBudgetReader itself,
 * so a page showing agents' spend shows exactly what GET /budget would (program #389).
 */
async function readerOf(access: Account.ContextAccess): Promise<Budget.Reader> {
  try {
    await requireBudgetReader(access);
    return { reader: true };
  } catch (error) {
    if (error instanceof HttpError && error.status === 403)
      return { reader: false };
    throw error;
  }
}

/**
 * GET /budget/readers?ids=: which of this owner's agents the caller may read the budget of, as
 * requireBudgetReader would answer at each agent's own Account, asked once at the owner for up to
 * Budget.MAX_READERS of them (program #389, githost#51). OwnedAgent decides whose
 * agents they are: an id this owner doesn't hold, or a half-made one, answers false. For each agent:
 * - (a) the agent itself; (b) its person owner;
 * - (c) the caller in its chain, read from this owner's record (AgentsSql.selectChains), entitled as
 *   isChainMember says: an agent or the owner at once, a person while a member of the organization;
 * - (d) otherwise, a person who owns the organization.
 * A peer agent outside its chain reads none (githost#530). The organization's Tenant is asked once,
 * and only when some agent needs it (1).
 * The auth-service bypass of requireBudgetReader isn't reachable here: the route takes a principal
 * or the fronts.
 */
async function readersOf(
  access: Account.ContextAccess,
  params: URLSearchParams,
): Promise<Budget.Readers> {
  const ids = readerIds(params);
  countItems(ids.length);
  const { context } = access;
  const { entity } = context;
  const principal = AccountOps.principalOf(access);
  if (principal === undefined || entity.type === "Bot") return { readers: [] };
  const owner = entity.accountId;
  const isOrg = entity.type === "Organization";
  const chains = AgentsSql.selectChains(context.sql, ids);
  let standings:
    | {
        readonly owners: ReadonlySet<number>;
        readonly members: ReadonlySet<number>;
      }
    | undefined;
  const standing = async (): Promise<{
    readonly owners: ReadonlySet<number>;
    readonly members: ReadonlySet<number>;
  }> => {
    standings ??= await AccountOps.orgStandingsOf(access, owner, [
      principal.id,
    ]);
    return standings;
  };
  const readers: number[] = [];
  for (const id of ids) {
    const chain = chains.get(id);
    if (chain === undefined) continue;
    if (await isReaderOf(id, chain)) readers.push(id);
  }
  return { readers };

  async function isReaderOf(
    id: number,
    chain: readonly number[],
  ): Promise<boolean> {
    if (principal === undefined) return false;
    // (a) and (b).
    if (principal.id === id) return true;
    if (principal.kind === "user" && principal.id === owner) return true;
    // (c): isChainMember; a chain member who isn't entitled is no owner either.
    if (chain.includes(principal.id)) {
      if (principal.kind === "agent" || principal.id === owner) return true;
      if (isOrg && (await standing()).members.has(principal.id)) return true;
    } else if (isOrg && principal.kind === "user") {
      // (d): isOrgOwner.
      if ((await standing()).owners.has(principal.id)) return true;
    }
    return false;
  }
}

/** The `ids` a readers check asks about: 1 to Budget.MAX_READERS account ids, comma-separated. */
function readerIds(params: URLSearchParams): readonly number[] {
  const text = params.get("ids") ?? "";
  const ids = text === "" ? [] : text.split(",").map(Number);
  if (
    ids.length === 0 ||
    ids.length > Budget.MAX_READERS ||
    ids.some((id) => !Number.isSafeInteger(id) || id <= 0)
  )
    throw invalid("ids: 1 to " + String(Budget.MAX_READERS) + " account ids");
  return [...new Set(ids)];
}

/**
 * The budget as its agent's own pages say it: its own ledger's; or, for an agent that spends from one
 * above it, no budget, and what it has spent (`used`, BudgetSpendOps.usedOf).
 */
function shownState(
  context: Account.Context,
  used: readonly Budget.Used[],
): Budget.State {
  const own = ownBooks(context);
  return own === undefined
    ? {
        ...Budget.NONE,
        spent: used.reduce((sum, u) => sum + u.microUsd, 0),
      }
    : Ledger.stateOf(own);
}

/** As shownState, asking what it needs (1 call for each budget the agent has spent from but its own). */
async function askShownState(
  context: Account.Context,
  rid: string,
): Promise<Budget.State> {
  return shownState(
    context,
    ownBooks(context) === undefined
      ? await BudgetSpendOps.usedOf(context, rid, { by: "total" })
      : [],
  );
}

/** Its own ledger, when it has its own budget, or had when it retired; undefined: it spends from another's. */
function ownBooks(context: Account.Context): Ledger.Books | undefined {
  const books = LedgerSql.booksOf(context);
  return LedgerSql.from(context) === context.entity.accountId ||
    books.closedAt !== null
    ? books
    : undefined;
}

/**
 * What was used besides model calls, over what its spend covers, as its owner's Tenant counts it, and with
 * `spentSince` what the agents below it spent since then (1 call for both).
 * Empty where that can't be asked now: the budget is read without them.
 */
async function timeOf(
  context: Account.Context,
  rid: string,
  spentSince: number | null,
): Promise<Pick<Budget.View, "time" | "below">> {
  const { env, entity } = context;
  if (entity.ownerId === null) return {};
  const over = ownBooks(context) === undefined ? "self" : "budget";
  try {
    const { countedSince, below, ...used } = await TenantClient.agentTime(
      {
        TenantDomain: env.TenantDomain,
        token: await signService({
          keys: env.SERVICE_KEYS,
          purpose: "usage",
          aud: ["repo"],
          acting: { for: entity.ownerId },
          rid,
        }),
      },
      { tenantId: entity.ownerId },
      entity.accountId,
      over,
      spentSince,
    );
    return {
      time: {
        machineMs: used.machineMs,
        ciSeconds: used.ciSeconds,
        own: used.own,
        since:
          countedSince !== null && LedgerSql.fromSince(context) < countedSince
            ? countedSince
            : null,
      },
      below,
    };
  } catch (error) {
    console.error(
      failureLine(`budget's time: ${String(entity.accountId)}`, error),
    );
    return {};
  }
}

/** GET /budget: how it stands, and a page of its ledger, newest first. */
async function getBudget(
  access: Account.ContextAccess,
  params: URLSearchParams,
): Promise<Budget.View> {
  await requireBudgetReader(access);
  const page = parsePage(params);
  const { context } = access;
  const now = Date.now();
  const [state, spendsFrom, { time, below }] = await Promise.all([
    askShownState(context, access.rid),
    BudgetSpendOps.payerOf(context, access.rid),
    timeOf(context, access.rid, page.spentSince),
  ]);
  const books = LedgerSql.booksOf(context);
  const slots = Ledger.daySlotsOf(books, now);
  const pace = Ledger.paceOfSlots(slots.map(([, microUsd]) => microUsd));
  // The open days are held; a page before them reads the day it's in, from the close before it.
  const from =
    page.before === null || page.before > books.until
      ? books
      : LedgerSql.booksBefore(context, page.before);
  const lines =
    page.limit === 0
      ? []
      : Ledger.linesOf(from)
          .reverse()
          .filter((l) => page.before === null || l.at < page.before);
  // Whole instants, so the next page can start from a time.
  let end = Math.min(page.limit, lines.length);
  while (end > 0 && lines[end]?.at === lines[end - 1]?.at) end++;
  const ledger = lines.slice(0, end);
  return {
    state,
    spentBelow:
      ownBooks(context) === undefined
        ? 0
        : Math.max(
            0,
            state.spent -
              BudgetSpendOps.usedHere(context, context.entity.accountId, {
                by: "total",
              }).reduce((sum, u) => sum + u.microUsd, 0),
          ),
    below,
    pace,
    slots,
    lowAt: Budget.lowOf(state, pace).soon ? now : null,
    ledger,
    next:
      end < lines.length
        ? (ledger.at(-1)?.at ?? null)
        : from.until > 0
          ? from.until
          : null,
    funded: Ledger.partsOf(books)
      .filter((p) => p.microUsd !== 0)
      .map((p) => ({ by: p.by, part: p.microUsd })),
    spendsFrom,
    time,
    gathering: GatherSql.view(context.sql, context.entity.accountId),
    gatheredWithout: GatherSql.short(context.sql, context.entity.accountId),
  };
}

/**
 * Whether somebody cut it off: retired, revoked or stopped. Its last calls are still counted, and
 * nobody should be asked for money for it. Started again, its next spend finds it low as before.
 */
function isHalted(context: Account.Context): boolean {
  const { retiredAt, revokedAt } = context.entity;
  return (
    retiredAt !== null ||
    revokedAt !== null ||
    StopOps.markOf(context) !== undefined
  );
}

const NEWS_RETRY_MS = 5_000;
const NEWS_RETRY_CAP_MS = 3_600_000;

/** How long news an agent must hear waits after its `tries`th failure: doubling to an hour, and never given up. */
const newsRetryMs = (tries: number): number =>
  Math.min(NEWS_RETRY_MS * 2 ** (tries - 1), NEWS_RETRY_CAP_MS);

/** Whether `error` is an answer, which asking again won't change, and not the lack of one. */
const isRefused = (error: unknown): boolean =>
  error instanceof HttpError && error.status < 500;

/**
 * Whether the agent's live session is asleep for want of budget, as its last turn was refused so: a
 * funding resumes it, its tell waking it (githost#126).
 */
function waitsOnBudget(context: Account.Context): boolean {
  const live = SessionSql.selectLive(context.sql, context.entity.accountId);
  return live !== undefined && Session.waitsOnBudget(live);
}

/** Whether the agent's session is up (starting or running): spending, or held by its plugin. */
function isUp(context: Account.Context): boolean {
  // As its compact state says it: a running session nothing takes for is unheard, not up.
  const live = SessionSql.selectLive(context.sql, context.entity.accountId);
  return (
    live !== undefined &&
    (live.state === "starting" ||
      (live.state === "running" && live.unheardAt === null))
  );
}

/** Queue a budget's news for its Inbox (budget/tell), in the caller's transaction. */
function noteTell(
  context: Account.Context,
  news: BudgetNews & { readonly news: Budget.TellMessage["news"] },
): void {
  QueueSql.enqueue<Budget.TellMessage>(
    context.sql,
    { type: "budget/tell", ...news },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** How long the start that follows a funding is waited for. It's asked at once, by the same press. */
const STARTS_WITHIN_MS = 60_000;
/** And how long, from the money, a restart that isn't over is: one still not over then, as on a computer that's gone, is let go. */
const RESTARTS_WITHIN_MS = 30 * 60_000;

/** Its funder starts it next: asleep, it's told of the money only if that start doesn't come. False: it isn't asleep. */
function noteStarts(
  context: Account.Context,
  news: Pick<Budget.StartsMessage, "by" | "title" | "at">,
): boolean {
  const live = SessionSql.selectLive(context.sql, context.entity.accountId);
  if (live?.state !== "asleep") return false;
  QueueSql.enqueue<Budget.StartsMessage>(
    context.sql,
    { type: "budget/starts", session: live.id, since: live.since, ...news },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: news.at + STARTS_WITHIN_MS,
    },
  );
  return true;
}

/**
 * Whether `live` still sleeps with its budget spent, as it did when `message`'s money came: in that very sleep, or put back
 * to it by a restart since that didn't start.
 */
const sleepsAsFunded = (
  { sql }: Account.Context,
  live: Pick<Session.Val, "accountId" | "id" | "state" | "since">,
  message: Budget.StartsMessage,
): boolean =>
  live.state === "asleep" &&
  live.id === message.session &&
  (live.since === message.since ||
    (SessionSql.selectLastRenewal(sql, live)?.startedAt ?? 0) >= message.at);

/** Whether `live` sleeps with its budget spent and was just given more, by whoever starts it next. */
const startsNext = (context: Account.Context, live: Session.Val): boolean =>
  QueueSql.messages<Budget.StartsMessage>(context.sql, "budget/starts").some(
    (m) => sleepsAsFunded(context, live, m),
  );

/**
 * The budget/starts message: asleep as it was, no start came, so it hears of its money. A restart that isn't over yet
 * may still fail and put it back to sleep, so that's waited for, a minute at a time and half an hour in all.
 */
function receiveStarts(
  context: Account.Context,
  message: Budget.StartsMessage,
): void {
  const { sql, entity } = context;
  const { by, title, at } = message;
  const to = entity.accountId;
  const live = SessionSql.selectLive(sql, to);
  if (live !== undefined && sleepsAsFunded(context, live, message))
    noteTell(context, { to, news: "funded", by, title, at });
  else if (
    Date.now() < at + RESTARTS_WITHIN_MS &&
    SessionSql.select(sql, { accountId: to, id: message.session })?.state ===
      "stopping"
  )
    QueueSql.enqueue<Budget.StartsMessage>(sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: Date.now() + STARTS_WITHIN_MS,
    });
}

/** The budget/tell message: tell its Inbox (1 call); unanswered, it queues its own successor until it is; refused, it's over. */
async function receiveTell(
  context: Account.Context,
  message: Budget.TellMessage,
): Promise<void> {
  const { to, news: what, by, title, at } = message;
  // The person has been asked again since, on the same line: it's that ask's now.
  if (
    what === "settled" &&
    LedgerSql.selectAsk(context.sql, context.entity.accountId) !== undefined
  )
    return;
  const news: BudgetNews = { to, news: what, by, title, at };
  const { told, refused } = await tellOnce(
    { context, rid: crypto.randomUUID() },
    news,
  );
  if (told || refused) return;
  const tries = (message.tries ?? 0) + 1;
  QueueSql.enqueue<Budget.TellMessage>(
    context.sql,
    { ...message, tries },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: Date.now() + newsRetryMs(tries),
      failing: true,
    },
  );
}

/** What a budget delivery says. */
interface BudgetNews {
  /** Who's told: the agent's creator (exhausted, settled), the agent itself (funded), or either (low). */
  readonly to: number;
  readonly news: "exhausted" | "funded" | "low" | "lowered" | "settled";
  /** Who caused it: the agent (its spend) or its funder; null: githost says so. */
  readonly by: number | null;
  readonly title: string;
  readonly at: number;
  /** What it's said once for: when money last came in. Absent: each time is news. */
  readonly once?: number | undefined;
}

type TellAccess = Pick<Account.ContextAccess, "context" | "rid">;

/**
 * In the caller's transaction, when money moved or the agent was stopped or retired: the line that asks a
 * person for money for it, if one stands, is settled once that's over (githost#730). It's over when the agent
 * is cut off, or has money and isn't running low. One that said it was spent is over once it has any:
 * they've just been asked, and it says so again when that's gone.
 */
function settleAsk(context: Account.Context): void {
  const { sql, entity } = context;
  if (entity.type !== "Bot") return;
  const ask = LedgerSql.selectAsk(sql, entity.accountId);
  if (ask === undefined) return;
  const books = LedgerSql.booksOf(context);
  const now = Date.now();
  if (!isHalted(context)) {
    if (books.exhaustedAt !== null) return;
    const low = Budget.lowOf(Ledger.stateOf(books), Ledger.paceOf(books, now));
    if (ask.news === "low" && (low.soon || low.day)) return;
  }
  const left = Ledger.leftOf(books);
  settle(
    context,
    ask,
    entity.retiredAt !== null
      ? " was retired, so it needs no more budget"
      : isHalted(context)
        ? " was stopped, so it needs no budget for now"
        : left === null
          ? " no longer has a budget of its own to run out of"
          : " has " + Budget.usdDown(left) + " to spend again",
    now,
  );
}

/** The line that asked a person for money for the agent is over, and says why. In the caller's transaction. */
function settle(
  context: Account.Context,
  ask: LedgerSql.Ask,
  why: string,
  at: number,
): void {
  LedgerSql.setAsk(context.sql, context.entity.accountId, undefined);
  noteTell(context, {
    to: ask.to,
    news: "settled",
    by: null,
    title: context.entity.login + why,
    at,
  });
}

/**
 * Tell an Inbox a budget's news (1 call): to a person, an account notice; to an agent, a Session
 * subject that settles on facet `budget` (its url never collides with the goal's), which wakes an
 * asleep one. A person has one line for each agent, which says the latest and is settled once it's over
 * (settleAsk). A courtesy: a failure is logged and answered false, not thrown.
 */
async function tell(access: TellAccess, news: BudgetNews): Promise<boolean> {
  return (await tellOnce(access, news)).told;
}

/** As tell, and whether the Inbox refused it, so asking again is no use. */
async function tellOnce(
  access: TellAccess,
  news: BudgetNews,
): Promise<{ readonly told: boolean; readonly refused: boolean }> {
  const { context } = access;
  const { entity } = context;
  if (entity.type !== "Bot") return { told: true, refused: false };
  // A person opens its fund box (program#393: the line's one act); the agent itself, its budget.
  const url =
    "/agents/" +
    entity.login +
    (isAgentId(news.to) ? "#budget" : "?tab=sessions&fund=1#fund");
  const delivery: InboxClient.Delivery = {
    event:
      "budget:" +
      String(entity.accountId) +
      ":" +
      news.news +
      ":" +
      String(news.once ?? news.at),
    repo: null,
    subject: isAgentId(news.to)
      ? { type: "Session", title: news.title, url }
      : {
          type: "AccountNotice",
          id: "budget:" + String(entity.accountId),
          title: news.title,
          url,
        },
    reason: "budget",
    involved: null,
    actor:
      news.by === null
        ? null
        : {
            accountId: news.by,
            kind: isAgentId(news.by) ? "Bot" : "User",
            ownerId: isAgentId(news.by) ? entity.ownerId : null,
          },
    retiredMentionId: null,
    watch: null,
    state: isAgentId(news.to)
      ? {
          v: news.at,
          // Each time is news: an Inbox drops what's as it last saw it, and the last was "funded" too.
          now: { budget: news.news + "@" + String(news.at) },
          was: { budget: "" },
        }
      : null,
    look: false,
    ...(news.news === "settled" ? { settled: true } : {}),
    admin: false,
    at: news.at,
  };
  // Kept before it's sent: were its answer lost, the line would stand with nothing to settle it.
  const ask =
    !isAgentId(news.to) && (news.news === "low" || news.news === "exhausted")
      ? { to: news.to, news: news.news }
      : undefined;
  if (ask !== undefined) LedgerSql.setAsk(context.sql, entity.accountId, ask);
  try {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "deliver",
      aud: ["repo"],
      acting: { for: news.to },
      rid: access.rid,
    });
    await InboxClient.deliver(
      { InboxDomain: context.env.InboxDomain, token },
      { accountId: news.to },
      delivery,
    );
    // Settled while they were being told, and that may have got there first: said again.
    if (
      ask !== undefined &&
      LedgerSql.selectAsk(context.sql, entity.accountId) === undefined
    )
      context.storage.transactionSync(() => {
        LedgerSql.setAsk(context.sql, entity.accountId, ask);
        settleAsk(context);
      });
    return { told: true, refused: false };
  } catch (error) {
    console.error(failureLine("budget: news for " + String(news.to), error));
    return { told: false, refused: isRefused(error) };
  }
}

/** What whoever can fund it is told when its budget is spent (budget-low-ops.ts, `spent`). */
function spentTitle(login: string, state: Budget.State): string {
  return (
    login +
    " used up its budget" +
    (state.budget === null ? "" : " of " + Budget.usd(state.budget)) +
    (state.allotted === 0
      ? ""
      : ", " + Budget.usd(state.allotted) + " of it handed on to its agents")
  );
}

/**
 * Who funds this agent by hand, by id: its person owner, a person in its chain, an owner of the
 * organization that owns it, or a site administrator (1 call). Never itself, and never another agent:
 * an agent funds out of its own budget (PUT /budget/children/:id at it).
 */
async function requireFunder(access: Account.ContextAccess): Promise<number> {
  const { caller, context } = access;
  const tree = treeOf(context);
  // A front's bug can't fund as an agent with no principal judged.
  if (
    caller.kind === "claims" &&
    caller.opened.claims.kind === "service" &&
    caller.opened.claims.acting.kind === "for"
  )
    throw forbidden("An agent funds only the agents it made");
  const principal = AccountOps.principalOf(access);
  if (principal === undefined) throw forbidden();
  if (AccountOps.isSelf(access))
    throw forbidden("An agent's budget is funded from above it");
  // Funding spends its funder's money: never on a fine-grained token.
  AccountOps.requireFullCredential(access);
  if (principal.kind === "agent")
    throw forbidden(
      "An agent funds an agent out of its own budget: PUT /budget/children/:id",
    );
  if (
    AccountOps.isPersonOwner(access) ||
    (await isInChainOrOrgOwner(access, tree)) ||
    (await AccountOps.letInAsAdmin(access))
  )
    return principal.id;
  throw forbidden();
}

/**
 * Who funds an agent as one, on auth's word for what it handed on (POST /budget/fundable): the agent that
 * made this one, never a peer outside its chain (githost#530).
 */
function requireAgentFunder(access: Account.ContextAccess): void {
  const tree = treeOf(access.context);
  const principal = AccountOps.principalOf(access);
  if (principal?.kind === "agent" && principal.id === tree.creatorId) return;
  throw forbidden("An agent funds the agents it made");
}

/** What was left when the agent retired, given back then; null when it had no budget, or hasn't. */
function returnedOf(context: Account.Context): number | null {
  const close = LedgerSql.booksOf(context).returned;
  return close === null ? null : -close.microUsd;
}

/** The caller's own seal, as a front passed it on or as it came; undefined when it has none. */
function sealOf(access: Account.ContextAccess): string | undefined {
  const { caller } = access;
  if (caller.kind !== "claims") return undefined;
  const { claims } = caller.opened;
  return claims.kind === "service" && claims.acting.kind === "on"
    ? claims.acting.seal
    : caller.seal;
}

export type { BudgetNews as News, TellAccess };
export {
  AMOUNT,
  askShownState,
  budgetAccess,
  getBudget,
  isAmount,
  isHalted,
  isUp,
  noteStarts,
  noteTell,
  ownBooks,
  readerOf,
  readersOf,
  receiveStarts,
  startsNext,
  receiveTell,
  requireAgentFunder,
  requireBudgetOf,
  requireBudgetReader,
  requireFunder,
  returnedOf,
  sealOf,
  shownState,
  settle,
  settleAsk,
  spentTitle,
  tell,
  tellOnce,
  isRefused,
  newsRetryMs,
  treeOf,
  waitsOnBudget,
};
