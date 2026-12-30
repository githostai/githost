// Moving money between budgets: people and agents fund an agent, set its budget up or down, and hand it a
// share of their own; a share goes back when its agent retires.
//
// Whoever pays writes it out of their ledger first, and queues the rest in the same transaction
// (budget/land), so money on its way is in neither budget, and lands in the end however often it's
// sent: an entry counts once, by its id (ledger-sql.ts append).
//
// - A person's money is new: it's written at the agent alone.
// - An agent's comes out of the budget it spends from, its own or one above it, at most what's left.
// - Given any, an agent that spent from another's budget has its own from then on, and what's under it
//   spends from that. The budget above hears so, and sends those who still ask it there.
// - A lower number takes what people gave first, then agents' parts, newest first, each back to the
//   budget it came from. It's never below what's spent and handed on: asked for less, it's set to that,
//   and it stops.
// - Taken away, what's left goes back the same way, and the agent spends from the budget of the agent
//   that made it, as if it had never had one; one a person made has no limit. What an agent it gave some
//   sends back later goes on to the budget it spends from now (noteWentOn).
// - Retired, what's left goes to the budget of the agent that made it, even below nothing. One a person
//   made keeps it.
import { failureLine } from "@githost/lib/failure-line";
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as SessionSql from "../session/session-sql.ts";
import { signService } from "../sign.ts";
import * as BudgetClient from "./budget-client.ts";
import * as BudgetLowOps from "./budget-low-ops.ts";
import * as BudgetOps from "./budget-ops.ts";
import * as BudgetSpendOps from "./budget-spend-ops.ts";
import * as BudgetToldOps from "./budget-told-ops.ts";
import * as Budget from "./budget.ts";
import * as GatherOps from "./gather-ops.ts";
import * as GatherSql from "./gather-sql.ts";
import * as Ledger from "./ledger.ts";
import * as LedgerSql from "./ledger-sql.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** More than the budget it comes out of has left: a smaller amount, or more budget there, would do. */
const tooMuch = (message: string): HttpError =>
  new HttpError({
    status: 422,
    type: "invalid",
    message,
    code: "budget_limit",
  });

const forbidden = (message: string): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message });

const retired = (): HttpError => invalid("This agent is retired");

/** The same key, for another funding: never applied, and said so. */
const keyReused = (): HttpError =>
  new HttpError({
    status: 422,
    type: "key-reused",
    message:
      "Idempotency-Key: this key named another funding (another amount or agent): nothing was added. Use a new key for a new funding",
  });

const changed = (budget: number | null): HttpError =>
  new HttpError({
    status: 409,
    type: "changed",
    message:
      "Its budget changed since you saw it (it's " +
      (budget === null ? "none" : Budget.usd(budget)) +
      " now): nothing was added. Set it again from that",
  });

/** A funding's id: its client's key for it, by who funds, or a new one. */
const fundingId = (by: number, key: string | undefined): string =>
  key === undefined
    ? "fund:" + crypto.randomUUID()
    : "key:" + String(by) + ":" + key;

/** Tells the budget above that this agent has its own, by the entry that gave it one: its id starts so. */
const OWN = "own:";

// ---- Landing

/** Send `entry` to `to`'s budget from the queue, in the caller's transaction. */
function queueLand(
  context: Account.Context,
  to: number,
  entry: Ledger.Entry,
  more: Pick<Budget.LandMessage, "undoes" | "removed"> = {},
): void {
  // The act in force goes with it, so where it lands its audit entry joins that act (githost#732).
  const cause = AuditSql.currentCause(context.sql);
  QueueSql.enqueue<Budget.LandMessage>(
    context.sql,
    {
      type: "budget/land",
      to,
      entry,
      ...more,
      ...(cause === null ? {} : { cause }),
    },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * Send money to `to`, or whoever its budget went on to (1 call each, at most Budget.MAX_PASSES in all). One count
 * for the whole way, through this account as often as it's sent back here: two that each say to ask the other end
 * at it. Idempotent, by its id. `reached` hears each it's sent on to.
 */
async function send(
  context: Account.Context,
  rid: string,
  to: number,
  body: Budget.LandBody,
  reached: (at: number, isFar: boolean) => void = () => {},
): Promise<Budget.Funded> {
  const self = context.entity.accountId;
  const access = await BudgetOps.budgetAccess(context, self, rid);
  let at = to;
  for (let calls = 0; ;) {
    if (at !== self && ++calls > Budget.MAX_PASSES) {
      reached(at, true);
      throw BudgetSpendOps.unreachable();
    }
    const landed =
      at === self
        ? landHere(context, body, Date.now())
        : await BudgetClient.land(access, { accountId: at }, body);
    if (!("ask" in landed)) return landed;
    at = landed.ask;
    reached(at, false);
  }
}

const LAND_RETRY_MS = 5_000;
const LAND_MAX_RETRY_MS = 3_600_000;
/** Where it only went as far as one message may, it goes on this much later. */
const LAND_ON_MS = 100;

/**
 * The budget/land message: never throws, and never gives up, since the money is in neither budget. The next try goes
 * on from where this one got to: with every budget above taken away, each only says to ask the next, and
 * there can be more of them than one message may ask.
 */
async function receiveLand(
  context: Account.Context,
  message: Budget.LandMessage,
): Promise<void> {
  const { to, undoes, removed, cause } = message;
  const entry = asItStands(context, message.entry);
  if (entry === undefined) return;
  let next = to;
  let wait = LAND_RETRY_MS;
  try {
    const { state } = await send(
      context,
      crypto.randomUUID(),
      to,
      {
        entry,
        ...(undoes === undefined ? {} : { undoes }),
        ...(cause === undefined ? {} : { cause }),
      },
      (at, isFar) => {
        next = at;
        if (isFar) wait = LAND_ON_MS;
      },
    );
    if (removed !== undefined) goOnAbove(context, removed, state);
  } catch (error) {
    console.error(
      failureLine(
        `budget/land: ${String(context.entity.accountId)} ${String(to)}`,
        error,
      ),
    );
    const tries = (message.tries ?? 0) + 1;
    QueueSql.enqueue<Budget.LandMessage>(
      context.sql,
      { ...message, to: next, tries },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        // Doubling either way, so two that each say to ask the other aren't asked without end.
        scheduled:
          Date.now() +
          Math.min(LAND_MAX_RETRY_MS, wait * 2 ** Math.min(tries, 12)),
        failing: true,
      },
    );
  }
}

/** POST /budget/land: money from another budget, on auth's word. */
function land(
  access: Account.ContextAccess,
  body: Budget.LandBody,
  now: number,
): Budget.Landed {
  const { caller, context } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.iss !== "auth" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.purpose !== "budget" ||
    caller.opened.claims.acting.kind !== "for"
  )
    throw forbidden("Only auth moves money between budgets");
  return landHere(context, body, now);
}

function landHere(
  context: Account.Context,
  { entry, undoes, cause }: Budget.LandBody,
  now: number,
): Budget.Landed {
  const self = context.entity.accountId;
  const from = LedgerSql.from(context);
  const replayed = replayOf(context, entry, undoes !== undefined);
  // One that went on from here goes on again: whoever brings it may not have got there.
  const wentOn =
    entry.microUsd === 0 ||
    LedgerSql.selectEntry(context, wentOnId(entry)) !== undefined;
  if (replayed !== undefined && (from === self || !wentOn)) return replayed;
  const undone =
    undoes === undefined ? undefined : LedgerSql.selectEntry(context, undoes);
  // Another agent's share comes back to the budget this one spends from; and so does its own, once it
  // has retired.
  if (
    from !== self &&
    (entry.agentId !== self || context.entity.retiredAt !== null)
  ) {
    // One it gave itself to an agent that was never made goes on as what it was: only these books say.
    if (
      replayed === undefined &&
      (undoes === undefined || undone !== undefined) &&
      context.entity.retiredAt === null
    )
      noteWentOn(
        context,
        undone === undefined ? entry : { ...entry, microUsd: -undone.microUsd },
        from,
        now,
      );
    return { ask: from };
  }
  // In the act that moved it, where it came with one: its audit entry joins it (audited).
  const landing = (change: () => Budget.Landed): Budget.Landed =>
    cause === undefined
      ? context.storage.transactionSync(change)
      : AuditActs.following(context, now, "budget-moved", change, cause);
  return landing((): Budget.Landed => {
    const e = { ...entry, at: now };
    if (entry.agentId === self) return fundedBy(context, e, false, now);
    const books = LedgerSql.booksOf(context);
    const share = books.shares.get(entry.agentId);
    if (
      undoes === undefined &&
      entry.microUsd === 0 &&
      entry.kind === "close" &&
      (share === undefined || (share.open === null && share.net === 0))
    )
      // It holds nothing from here: there's nothing to close.
      return { state: Ledger.stateOf(books), resumed: false };
    if (undoes === undefined || undone !== undefined)
      move(
        context,
        [undone === undefined ? e : { ...e, microUsd: -undone.microUsd }],
        now,
      );
    return {
      state: Ledger.stateOf(LedgerSql.booksOf(context)),
      resumed: false,
    };
  });
}

/** At an agent whose own budget was taken away: its entry for a share's money that came back and went on. */
const wentOnId = (entry: Ledger.Entry): string => Ledger.WENT_ON + entry.id;

/**
 * Money comes back after this agent's own budget was taken away: it goes on to `from`, and its books say so.
 * A share it handed on, left as it was, would send that agent back to one that's over once this one has a
 * budget again (githost#1140). Money another handed on is written too: brought here again by then, it would
 * land a second time. Whoever brought it lands it at `from` next, and so does this one's queue, should they
 * not get to: it counts there once, by its id.
 */
function noteWentOn(
  context: Account.Context,
  entry: Ledger.Entry,
  from: number,
  now: number,
): void {
  const { self, shares } = LedgerSql.booksOf(context);
  const share = shares.get(entry.agentId);
  if (
    entry.microUsd === 0 &&
    (share === undefined || (share.open === null && share.net === 0))
  )
    return;
  context.storage.transactionSync(() => {
    LedgerSql.append(context, { ...entry, at: now });
    if (entry.microUsd !== 0)
      LedgerSql.append(
        context,
        Ledger.moneyEntry({
          id: wentOnId(entry),
          kind: "close",
          at: now,
          microUsd: -entry.microUsd,
          agentId: self,
          otherId: from,
          byId: entry.byId,
        }),
      );
    queueLand(context, from, entry);
    BudgetToldOps.moved(context);
  });
}

/**
 * The answer to an entry that's already here: the budget as it stands now, and nothing moved. Undefined
 * when it isn't here. Another amount or agent under its id is refused; but an undo is sent with no amount, and
 * written with what it undid, so its amount says nothing.
 */
function replayOf(
  context: Account.Context,
  entry: Ledger.Entry,
  isUndo = false,
): Budget.Funded | undefined {
  const was = LedgerSql.selectEntry(context, entry.id);
  if (was === undefined) return undefined;
  if (
    (!isUndo && was.microUsd !== entry.microUsd) ||
    was.agentId !== entry.agentId
  )
    throw keyReused();
  return {
    state: Ledger.stateOf(LedgerSql.booksOf(context)),
    resumed: false,
    replayed: true,
  };
}

// ---- What a movement sets off

/** Who moved money, as its Ledger row keeps them: an id, with no credential (the Ledger keeps none). */
function moverOf(byId: number | null): Audit.Actor {
  return {
    by:
      byId === null
        ? null
        : {
            kind: isAgentId(byId) ? "agent" : "user",
            id: byId,
            owner: null,
            chain: [],
          },
    through: null,
    login: null,
  };
}

/**
 * Run `change`, which writes `entries` to this account's ledger, with the audit log's record of what it
 * did to this agent's own budget (githost#732): one `funds` entry for the act, `on` the agent, from its
 * budget before to after, when it changed. Every funding, raise, lowering, removal, hand-on and
 * return comes through here, so no route can move money without it. Under the act in force when the
 * caller's request began one (byCaller), else as who its Ledger row says moved it. A repeat moves
 * nothing and writes nothing. In the caller's transaction.
 */
function audited<T>(
  context: Account.Context,
  entries: readonly Ledger.Entry[],
  now: number,
  change: () => T,
): T {
  const self = context.entity.accountId;
  const own = entries.find((e) => e.kind !== "spend" && e.agentId === self);
  if (own === undefined) return change();
  return AuditActs.within(
    context,
    now,
    moverOf(own.byId),
    "budget-moved",
    () => {
      const before = Ledger.stateOf(LedgerSql.booksOf(context)).budget;
      const result = change();
      const after = Ledger.stateOf(LedgerSql.booksOf(context)).budget;
      if (after !== before)
        AuditSql.entry(context.sql, {
          what: "funds",
          who: { kind: "account", id: self },
          on: { kind: "agent", id: self },
          before: before === null ? null : { allotted: before },
          // Where it came from (an agent's budget, or null: its people's own), and its Ledger row.
          after: {
            allotted: after,
            from: own.otherId,
            kind: own.kind,
            entry: own.id,
          },
        });
      return result;
    },
  );
}

/**
 * Write movements to this account's ledger, and what they change: agents stopped for want of money hear
 * when there's some again. `uses`: this agent handed it on itself, so using it up that way is said as
 * spending it is. In the caller's transaction.
 */
function move(
  context: Account.Context,
  entries: readonly Ledger.Entry[],
  now: number,
  uses = false,
): void {
  const wasSpent = LedgerSql.booksOf(context).exhaustedAt !== null;
  audited(context, entries, now, () => {
    for (const e of entries) LedgerSql.append(context, e);
  });
  const books = LedgerSql.booksOf(context);
  if (wasSpent && books.exhaustedAt === null) {
    // While the rest is taken back to here, they hear once it's all here, and what's left then.
    if (!GatherSql.isTaking(context.sql, books.self))
      BudgetSpendOps.noteRaised(context);
  } else if (uses && !wasSpent && books.exhaustedAt !== null)
    BudgetLowOps.noteSpent(context, books, undefined);
  else if (uses) BudgetLowOps.noteLow(context, books, now);
  BudgetToldOps.moved(context);
}

/**
 * Money for this agent, in the caller's transaction. Given some for the first time, it has its own
 * budget from now on: its limit starts where it stands, so what's left is what came.
 */
function receive(context: Account.Context, e: Ledger.Entry, now: number): void {
  const books = LedgerSql.booksOf(context);
  const { self } = books;
  const from = LedgerSql.from(context);
  if (books.limited) move(context, [{ ...e, kind: "transfer" }], now);
  else if (books.sum === 0) move(context, [{ ...e, kind: "open" }], now);
  else
    move(
      context,
      [
        Ledger.moneyEntry({
          id: "open:" + e.id,
          kind: "open",
          at: e.at - 1,
          microUsd: -books.sum,
          agentId: self,
          byId: e.byId,
        }),
        { ...e, kind: "transfer" },
      ],
      now,
    );
  if (from === self) return;
  LedgerSql.setFrom(context.sql, self, self, now);
  if (e.otherId !== from || e.kind !== "open")
    // The budget it spent from sends whoever is under this agent here from now on.
    queueLand(
      context,
      from,
      Ledger.moneyEntry({
        id: OWN + e.id,
        kind: "open",
        at: now,
        microUsd: 0,
        agentId: self,
        byId: e.byId,
      }),
    );
}

/**
 * Money for this agent, and telling it: when it ends a spent budget (its own, or `stopped`: the one it
 * spent from), and a session that's up even when it doesn't, since a plugin stopped on its own count,
 * with its use not yet reported, hasn't been counted spent, and only this tells it to go on. One asleep
 * with nothing spent hears nothing: a delivery would wake it to read just this, and it reads its budget
 * when it wakes. `starts`: nor does one asleep that its funder starts next,
 * which that start wakes, unless it never comes (noteStarts).
 */
function fundedBy(
  context: Account.Context,
  e: Ledger.Entry,
  stopped: boolean,
  now: number,
  starts = false,
): Budget.Funded {
  const wasSpent = LedgerSql.booksOf(context).exhaustedAt !== null;
  receive(context, e, now);
  const books = LedgerSql.booksOf(context);
  const state = Ledger.stateOf(books);
  const resumed =
    (wasSpent || stopped || BudgetOps.waitsOnBudget(context)) &&
    state.exhaustedAt === null;
  if (resumed || BudgetOps.isUp(context)) {
    const left = Ledger.leftOf(books);
    const news = {
      by: e.byId,
      title:
        "Budget: funded" +
        (left === null ? "" : ", " + Budget.usd(left) + " to spend"),
      at: now,
    };
    if (!starts || !BudgetOps.noteStarts(context, news))
      BudgetOps.noteTell(context, { to: books.self, news: "funded", ...news });
  }
  return { state, resumed };
}

// ---- People

/**
 * Whether the budget above that this agent spends from is spent, before money of its own ends that (1
 * call for each passed on to). One that can't be reached says nothing: the money still counts.
 */
async function stoppedAbove(access: Account.ContextAccess): Promise<boolean> {
  const { context } = access;
  const self = context.entity.accountId;
  if (LedgerSql.from(context) === self) return false;
  try {
    const { budgetId, spentAt } = await BudgetSpendOps.standing(
      context,
      access.rid,
    );
    return budgetId !== self && spentAt !== null;
  } catch (error) {
    console.error(
      failureLine(`budget: reading the one above ${String(self)}`, error),
    );
    return false;
  }
}

/** Its own budget as its setters see it; null: none. */
const ownBudget = (context: Account.Context): number | null =>
  Ledger.stateOf(LedgerSql.booksOf(context)).budget;

/**
 * POST /budget/fund: more budget, by a person. One without a budget of its own gets one: what it has
 * spent of its own, plus `amount`.
 */
async function fund(
  access: Account.ContextAccess,
  body: Budget.FundBody,
  now: number,
): Promise<Budget.Funded> {
  const by = await BudgetOps.requireFunder(access);
  const { context } = access;
  const stopped = await stoppedAbove(access);
  // After the awaits: read the agent and its budget as they stand now.
  if (context.entity.retiredAt !== null) throw retired();
  const entry = Ledger.moneyEntry({
    id: fundingId(by, body.key),
    kind: "transfer",
    at: now,
    microUsd: body.amount,
    agentId: context.entity.accountId,
    byId: by,
  });
  // As the caller: the audit log's `funds` entry names them and their credential (audited).
  return AuditActs.byCaller(access, now, (): Budget.Funded => {
    const replayed = replayOf(context, entry);
    if (replayed !== undefined) return replayed;
    const budget = ownBudget(context);
    if (body.was !== undefined && budget !== body.was) throw changed(budget);
    GatherSql.addMore(context.sql, context.entity.accountId, body.amount);
    return fundedBy(context, entry, stopped, now, body.starts === true);
  });
}

/** Who sets a budget: a person, or the agent that made it. */
type Setter = "person" | "maker";

/**
 * Who sets it: the agent that made it (`maker`), or a person who may fund it (its person owner, an
 * owner of its organization, a person in its chain, a site administrator). Never itself, never a peer
 * agent outside its chain (githost#530), never on a fine-grained token.
 */
async function requireSetter(
  access: Account.ContextAccess,
): Promise<{ readonly by: number; readonly as: Setter }> {
  const principal = AccountOps.principalOf(access);
  const tree = BudgetOps.treeOf(access.context);
  if (principal?.kind === "agent" && !AccountOps.isSelf(access)) {
    if (principal.id === tree.creatorId) {
      AccountOps.requireFullCredential(access);
      return { by: principal.id, as: "maker" };
    }
    throw forbidden("An agent sets the budget of the agents it made");
  }
  return { by: await BudgetOps.requireFunder(access), as: "person" };
}

/** Whose money a setter may take: a maker all but people's. */
const mayTake =
  (as: Setter) =>
  (part: Ledger.Part): boolean =>
    as === "person" || part.by !== null;

/**
 * An entry that tells a budget above whether this agent has its own, as that stands when it's sent: one
 * that took a while to get there never undoes what came after it. undefined: there's nothing to say.
 */
function asItStands(
  context: Account.Context,
  entry: Ledger.Entry,
): Ledger.Entry | undefined {
  const books = LedgerSql.booksOf(context);
  if (entry.agentId !== books.self) return entry;
  if (entry.id.startsWith(OWN))
    return LedgerSql.from(context) === books.self ? entry : undefined;
  if (!entry.id.startsWith(Ledger.REMOVED) || !books.limited) return entry;
  return entry.microUsd === 0 ? undefined : { ...entry, kind: "transfer" };
}

/**
 * Its own budget was taken away and the one above has heard, so what it spends goes there: its home and
 * the agents it stopped hear, and the agent itself, as fundedBy says. `state`: the budget above's.
 */
function goOnAbove(
  context: Account.Context,
  { by, wasSpent, quiet }: NonNullable<Budget.LandMessage["removed"]>,
  state: Budget.State,
): void {
  const self = context.entity.accountId;
  if (LedgerSql.from(context) === self || context.entity.retiredAt !== null)
    return;
  const now = Date.now();
  const left = Budget.headroomOf(state);
  const goes = state.exhaustedAt === null;
  context.storage.transactionSync(() => {
    if (quiet === true) {
      BudgetToldOps.moved(context);
      return;
    }
    if (goes) SessionSql.setHeld(context.sql, self, null);
    BudgetToldOps.moved(context);
    if (goes && wasSpent) BudgetSpendOps.noteRaised(context);
    if (
      BudgetOps.isUp(context) ||
      (goes && (wasSpent || BudgetOps.waitsOnBudget(context)))
    )
      BudgetOps.noteTell(context, {
        to: self,
        news: goes ? "funded" : "lowered",
        by,
        title:
          "Budget: you have none of your own now, and spend from the one above you" +
          (!goes
            ? ", which is spent, so nothing more is sent to the model until it's raised. Save your work now"
            : left === null
              ? ""
              : ", " + Budget.usdDown(left) + " left to share"),
        at: now,
      });
  });
}

/**
 * Who may take a budget away: whoever may set it, and an agent only where no person has given, raised or
 * lowered any of it, and every part is one it may take. A limit a person set stays until a person says
 * otherwise, whichever way their setting moved the money.
 */
function requireRemover(books: Ledger.Books, as: Setter): void {
  if (as === "person") return;
  if (books.byPerson)
    throw forbidden(
      "A person set this budget, so a person takes it away. You can lower it by what you gave",
    );
  if (
    Ledger.partsOf(books).some(
      (p) => p.from !== null && p.microUsd > 0 && !mayTake(as)(p),
    )
  )
    throw forbidden(
      "Others gave it part of this budget: the agent that made it or a person takes it away. You can lower it by what you gave",
    );
}

/**
 * Take its own budget away, in the caller's transaction: each part of what's left goes back to the budget
 * it came from, and it spends from its maker's from now on, which also takes what it's over by, as when
 * it retires. One a person made has no limit. `quiet`: it hears later, with everyone (GatherOps.heard).
 */
function remove(
  context: Account.Context,
  { by, as }: { readonly by: number; readonly as: Setter },
  now: number,
  quiet = false,
): Budget.HasSet {
  const books = LedgerSql.booksOf(context);
  const { self } = books;
  const was = Ledger.stateOf(books);
  if (was.budget === null)
    return { set: true, state: was, floor: false, back: 0, resumed: false };
  requireRemover(books, as);
  const left = Ledger.leftOf(books) ?? 0;
  const { creatorId } = BudgetOps.treeOf(context);
  const above = isAgentId(creatorId) ? creatorId : null;
  const taken = Ledger.take(Ledger.partsOf(books), left, () => true);
  const backTo = new Map<number, number>();
  // Each budget that may count it as having its own hears it doesn't.
  for (const to of [
    ...(above === null ? [] : [above]),
    ...Ledger.partsOf(books).map((p) => p.from),
    ...LedgerSql.selectAllFrom(context.sql, self),
  ])
    if (to !== null && to !== self) backTo.set(to, 0);
  for (const { part, microUsd } of taken)
    if (part.from !== null) backTo.set(part.from, microUsd);
  if (above !== null && left < 0) backTo.set(above, left);
  const wasSpent = was.exhaustedAt !== null;
  const ended = Ledger.moneyEntry({
    id: Ledger.REMOVED + crypto.randomUUID(),
    kind: "close",
    at: now,
    microUsd: -left,
    agentId: self,
    byId: by,
  });
  for (const [to, microUsd] of backTo)
    queueLand(
      context,
      to,
      { ...ended, id: ended.id + ":" + String(to), microUsd, otherId: self },
      to === above
        ? { removed: { by, wasSpent, ...(quiet ? { quiet } : {}) } }
        : {},
    );
  const answer = {
    set: true,
    floor: false,
    back: [...backTo.values()].reduce((sum, m) => sum + Math.max(0, m), 0),
  } as const;
  if (above !== null) {
    audited(context, [ended], now, () => LedgerSql.append(context, ended));
    LedgerSql.setFrom(context.sql, self, above, now);
    BudgetToldOps.moved(context);
    const state = Ledger.stateOf(LedgerSql.booksOf(context));
    return { ...answer, state, resumed: false };
  }
  move(context, [ended], now);
  const resumed = wasSpent || BudgetOps.waitsOnBudget(context);
  if (resumed || BudgetOps.isUp(context))
    BudgetOps.noteTell(context, {
      to: self,
      news: "funded",
      by,
      title: "Budget: taken away, so there's no limit on what you spend",
      at: now,
    });
  const state = Ledger.stateOf(LedgerSql.booksOf(context));
  return { ...answer, state, resumed };
}

/**
 * PUT /budget: set it to a number, or to what may still be spent, from the one its setter saw, or take it
 * away (see the top of this file).
 */
async function setBudget(
  access: Account.ContextAccess,
  body: Budget.SetBody,
  now: number,
): Promise<Budget.SetAnswer> {
  if ("more" in body && body.takeBack)
    return await GatherOps.start(access, body, now);
  const { by, as } = await requireSetter(access);
  const { context } = access;
  const stopped = await stoppedAbove(access);
  // After the awaits: the agent and its budget as they stand now.
  if (context.entity.retiredAt !== null) throw retired();
  // As the caller: the audit log's `funds` entry names them and their credential (audited).
  return AuditActs.byCaller(access, now, (): Budget.SetAnswer => {
    const was = Ledger.stateOf(LedgerSql.booksOf(context));
    if (was.budget !== body.was) return { set: false, state: was };
    const answer =
      "budget" in body && body.budget === null
        ? remove(context, { by, as }, now)
        : setTo(
            context,
            { by, as, stopped },
            "more" in body ? { more: body.more } : { budget: body.budget ?? 0 },
            now,
          );
    if (as === "person") GatherOps.callOff(context, now);
    return answer;
  });
}

/** What a set says of its budget to its agent, by its state and what's left. */
type SetTitle = (state: Budget.State, left: number) => string;

/**
 * Set this budget to a number, or to what's gone and `more`, and tell its agent, in the caller's
 * transaction. `stopped`: the budget it spent from was spent.
 */
function setTo(
  context: Account.Context,
  {
    by,
    as,
    stopped,
    title,
  }: {
    readonly by: number;
    readonly as: Setter;
    readonly stopped: boolean;
    /** What it's told; left out, what setTitle says. */
    readonly title?: SetTitle | undefined;
  },
  to: { readonly budget: number } | { readonly more: number },
  now: number,
): Budget.HasSet {
  const books = LedgerSql.booksOf(context);
  const { self } = books;
  const was = Ledger.stateOf(books);
  const gone = was.spent + was.allotted;
  const budget = "more" in to ? gone + to.more : to.budget;
  const base = was.budget ?? gone;
  const taken = takenBy(books, as, base - Math.max(gone, budget), now);
  const back = taken.reduce((sum, t) => sum + t.microUsd, 0);
  const target = Math.max(gone, budget, base - back);
  if (as !== "person" && target > base)
    throw invalid(
      "An agent raises another's budget out of its own: fund it (PUT /budget/children/:id)",
    );
  const id = "set:" + crypto.randomUUID();
  if (target > base || was.budget === null)
    receive(
      context,
      Ledger.moneyEntry({
        id,
        kind: "transfer",
        at: now,
        microUsd: target - base,
        agentId: self,
        byId: by,
      }),
      now,
    );
  else lower(context, taken, { by, id }, now);
  const state = Ledger.stateOf(LedgerSql.booksOf(context));
  const resumed =
    (was.exhaustedAt !== null || stopped || BudgetOps.waitsOnBudget(context)) &&
    state.exhaustedAt === null;
  const lowered = target < base;
  // A raise or lowering is told even when it didn't end a spent budget, to a session that's up
  // (fundedBy says why). One asleep hears only what ends a spent budget.
  if (resumed || ((lowered || target > base) && BudgetOps.isUp(context)))
    BudgetOps.noteTell(context, {
      to: self,
      news: lowered && !resumed ? "lowered" : "funded",
      by,
      title:
        title?.(state, Budget.headroomOf(state) ?? 0) ??
        setTitle(state, lowered),
      at: now,
    });
  return {
    set: true,
    state,
    floor: budget < target,
    back: taken
      .filter((t) => t.part.from !== null)
      .reduce((sum, t) => sum + t.microUsd, 0),
    resumed,
  };
}

/**
 * What a lowering by `amount` takes, and from whom. A person's also takes what's nobody's part: what a
 * retired agent sent back of other people's money, say, which only came in here with it.
 */
function takenBy(
  books: Ledger.Books,
  as: Setter,
  amount: number,
  now: number,
): readonly Ledger.Taken[] {
  const taken = Ledger.take(Ledger.partsOf(books), amount, mayTake(as));
  const rest = amount - taken.reduce((sum, t) => sum + t.microUsd, 0);
  return as === "person" && rest > 0
    ? [
        ...taken,
        {
          part: { from: null, by: null, microUsd: rest, since: now },
          microUsd: rest,
        },
      ]
    : taken;
}

/** Take what a lowering took out of this budget, each part back to where it came from. */
function lower(
  context: Account.Context,
  taken: readonly Ledger.Taken[],
  act: { readonly by: number; readonly id: string },
  now: number,
): void {
  const self = context.entity.accountId;
  const entries = taken.map(({ part, microUsd }, i) =>
    Ledger.moneyEntry({
      id: act.id + ":" + String(i),
      kind: "transfer",
      at: now,
      microUsd: -microUsd,
      agentId: self,
      otherId: part.from,
      byId: act.by,
    }),
  );
  move(context, entries, now);
  for (const e of entries)
    if (e.otherId !== null)
      queueLand(context, e.otherId, {
        ...e,
        microUsd: -e.microUsd,
        otherId: self,
      });
}

/** What the agent hears of a set. */
function setTitle(state: Budget.State, lowered: boolean): string {
  const left = Budget.usdDown(Math.max(0, Budget.headroomOf(state) ?? 0));
  const to = Budget.usd(state.budget ?? 0);
  if (!lowered) return "Budget: set to " + to + ", " + left + " to spend";
  return (
    "Budget: lowered to " +
    to +
    (state.exhaustedAt !== null
      ? ", what you had already spent, so nothing more is sent to the model until it's raised. Save your work now"
      : ", " + left + " left. Save your work before it runs out")
  );
}

// ---- Agents

/**
 * POST /budget/give, at the budget an agent hands money on from: out of what's left, written here
 * first, and sent on from here too (`land`), should the giver not get to.
 */
function give(
  access: Account.ContextAccess,
  body: Budget.GiveBody,
  now: number,
): Budget.Given {
  BudgetOps.requireBudgetOf(access, body.giver);
  const { context } = access;
  return (
    BudgetSpendOps.passesOn(context) ??
    BudgetSpendOps.nearer(context, {
      agentId: body.giver,
      chain: body.chain,
    }) ??
    giveHere(context, body, now)
  );
}

function giveHere(
  context: Account.Context,
  { entry, land: sendOn }: Budget.GiveBody,
  now: number,
): Exclude<Budget.Given, Budget.Ask> {
  return context.storage.transactionSync(() => {
    const books = LedgerSql.booksOf(context);
    const out = {
      ...entry,
      at: now,
      microUsd: -entry.microUsd,
      otherId: entry.agentId,
    };
    const was = LedgerSql.selectEntry(context, entry.id);
    if (was === undefined) {
      const left = books.closedAt === null ? Ledger.leftOf(books) : 0;
      if (left !== null && entry.microUsd > left)
        return { allotted: false, short: Math.max(0, left) };
      move(context, [out], now, true);
      if (sendOn)
        queueLand(context, entry.agentId, { ...entry, otherId: books.self });
    } else if (was.microUsd !== out.microUsd || was.agentId !== out.agentId)
      throw keyReused();
    return {
      allotted: true,
      state: Ledger.stateOf(LedgerSql.booksOf(context)),
    };
  });
}

/** Hand money on from the budget this agent spends from (1 call for each passed on to, none for its own). */
async function giveFrom(
  context: Account.Context,
  rid: string,
  entry: Ledger.Entry,
  sendOn: boolean,
  most = Budget.MAX_PASSES,
): Promise<{
  readonly budgetId: number;
  readonly given: Exclude<Budget.Given, Budget.Ask>;
}> {
  const self = context.entity.accountId;
  const body: Budget.GiveBody = {
    giver: self,
    chain: BudgetOps.treeOf(context).chain,
    entry,
    land: sendOn,
  };
  const asked = await BudgetSpendOps.askBudget<
    Exclude<Budget.Given, Budget.Ask>
  >(context, rid, (access, ref) => BudgetClient.give(access, ref, body), most);
  return asked === undefined
    ? { budgetId: self, given: giveHere(context, body, Date.now()) }
    : { budgetId: asked.at, given: asked.answer };
}

/** How far a give that wasn't answered is passed on when it's asked again: it starts from the budget last asked. */
const GIVE_AGAIN = 4;

/** Nobody answered whether the money left, twice. */
const notKnown = (): HttpError =>
  new HttpError({
    status: 503,
    type: "unavailable",
    message:
      "The budget didn't answer, so it isn't known whether the money left. Look at what's left before you fund it again: if it left, it arrives by itself",
  });

/**
 * PUT /budget/children/:id: the agent itself hands `amount` of the budget it spends from to an agent it
 * made, never a peer outside its chain (githost#530). That one judges
 * it first (1 call), then the budget writes it out (asked twice at most), then it lands (1). Short, nothing moves and what's
 * left is answered.
 */
async function handOn(
  access: Account.ContextAccess,
  childId: number,
  body: Budget.AllotBody,
  now: number,
): Promise<Budget.Allotted> {
  const { context, rid } = access;
  const self = context.entity.accountId;
  BudgetOps.treeOf(context);
  if (!AccountOps.isSelf(access))
    throw forbidden("Only the agent itself hands on its budget");
  if (childId === self)
    throw forbidden("An agent's budget is funded from above it");
  const id = fundingId(self, body.key);
  // On its own seal, so an agent it didn't make can judge it as an agent of its organization.
  const seal = BudgetOps.sealOf(access);
  const { limited } = await BudgetClient.fundable(
    {
      AccountDomain: context.env.AccountDomain,
      token: await signService({
        keys: context.env.SERVICE_KEYS,
        purpose: "budget",
        aud: ["auth"],
        acting: seal === undefined ? { for: self } : { on: seal },
        rid,
      }),
    },
    { accountId: childId },
    { id, ...(body.was === undefined ? {} : { was: body.was }) },
  );
  const entry = Ledger.moneyEntry({
    id,
    kind: limited ? "transfer" : "open",
    at: now,
    microUsd: body.amount,
    agentId: childId,
    byId: self,
  });
  const { budgetId, given } = await giveFrom(context, rid, entry, true).catch(
    async (error: unknown) => {
      if (error instanceof HttpError && error.status < 500) throw error;
      // The budget may have written it out, and its answer been lost. The same entry is written once, so asking
      // again says how it stands (githost#858).
      console.error(
        failureLine(
          `budget/children: asked again: ${String(self)} ${String(childId)}`,
          error,
        ),
      );
      return await giveFrom(context, rid, entry, true, GIVE_AGAIN).catch(
        (again: unknown) => {
          if (again instanceof HttpError && again.status < 500) throw again;
          throw notKnown();
        },
      );
    },
  );
  if (!given.allotted) return given;
  // Its act, by the agent and its credential, goes with the money: the child's audit entry joins it.
  const { by, through } = AuditActs.actorOf(access);
  const cause: Audit.Cause = {
    act: crypto.randomUUID(),
    by,
    admin: false,
    through,
  };
  const child = await send(context, rid, childId, {
    entry: { ...entry, otherId: budgetId },
    cause,
  }).catch((error: unknown) => {
    // The money is out, and budget/land, queued with it, sends it until it lands. An error here would say
    // nothing had moved, and the funder would pay again (githost#858).
    console.error(
      failureLine(
        `budget/children: on its way: ${String(self)} ${String(childId)}`,
        error,
      ),
    );
    return null;
  });
  return { allotted: true, state: given.state, child };
}

/** POST /budget/fundable: may the agent asking fund this one, and has this one a budget of its own? */
async function fundable(
  access: Account.ContextAccess,
  body: Budget.FundableBody,
): Promise<Budget.Fundable> {
  BudgetOps.requireAgentFunder(access);
  const { context } = access;
  if (context.entity.retiredAt !== null) throw retired();
  LedgerSql.from(context);
  const budget = ownBudget(context);
  if (
    body.was !== undefined &&
    body.was !== budget &&
    LedgerSql.selectEntry(context, body.id) === undefined
  )
    throw changed(budget);
  return { limited: budget !== null };
}

// ---- Making, retiring and moving agents

const shareId = (childId: number): string => "open:" + String(childId);

const madeWithAnother = (): HttpError =>
  invalid(
    "budget: this agent is already being made with another budget; give the same one to finish it",
  );

/** Whether an agent this one is making has had its share written out already (1 call or more, or none). */
async function sharedAlready(
  context: Account.Context,
  rid: string,
  childId: number,
): Promise<boolean> {
  const self = context.entity.accountId;
  const from = LedgerSql.from(context);
  const chain = [self, ...BudgetOps.treeOf(context).chain];
  if (from === self)
    return (
      BudgetSpendOps.nearer(context, { agentId: childId, chain }) !== undefined
    );
  const asked = await BudgetSpendOps.follow<Budget.Standing>(
    context,
    rid,
    from,
    (access, ref) =>
      BudgetClient.askBelow(access, ref, { agentId: childId, chain }),
    { self: childId },
  );
  return asked.at === "here";
}

/**
 * A share for an agent this one is making (tree-ops startMaking): written out of the budget this one
 * spends from before the agent exists, which is constructed with the same entry. The same again changes
 * nothing (`again`: it was recorded before), and another amount is refused. With no amount, it spends
 * from this agent's budget. Whose budget that is.
 */
async function shareMaking(
  access: Account.ContextAccess,
  childId: number,
  share: { readonly amount: number | null; readonly again: boolean },
  now: number,
): Promise<number> {
  const { context, rid } = access;
  const self = context.entity.accountId;
  const { amount } = share;
  if (amount === null) {
    if (share.again && (await sharedAlready(context, rid, childId)))
      throw madeWithAnother();
    return LedgerSql.from(context);
  }
  const { budgetId, given } = await giveFrom(
    context,
    rid,
    Ledger.moneyEntry({
      id: shareId(childId),
      kind: "open",
      at: now,
      microUsd: amount,
      agentId: childId,
      byId: self,
    }),
    false,
  ).catch((error: unknown) => {
    if (error instanceof HttpError && error.status === 422)
      throw madeWithAnother();
    throw error;
  });
  if (!given.allotted)
    throw tooMuch(
      "budget: at most " +
        Budget.usd(Math.floor(given.short / 10_000) * 10_000) +
        " now: it comes out of the budget " +
        context.entity.login +
        " spends from, which has no more left",
    );
  return budgetId;
}

/**
 * Take back what shareMaking gave an agent that wasn't made, if it gave any. In the caller's transaction. It
 * starts from this agent's own budget, which may have given it and been taken away since.
 */
function unshareMaking(
  context: Account.Context,
  childId: number,
  now: number,
): void {
  const self = context.entity.accountId;
  queueLand(
    context,
    self,
    Ledger.moneyEntry({
      id: "undo:" + String(childId),
      kind: "close",
      at: now,
      microUsd: 0,
      agentId: childId,
      byId: self,
    }),
    { undoes: shareId(childId) },
  );
}

/**
 * The budget an agent is made with (its construction, in that stretch): a person's agent its own, with
 * no limit unless it's given an amount; an agent's, its share when it's given one, else `budgetId`, its
 * maker's.
 */
function construct(
  context: Account.Context,
  made: {
    readonly amount: number | null;
    readonly by: number;
    readonly budgetId: number | null;
  },
  now: number,
): void {
  const self = context.entity.accountId;
  const { amount, by } = made;
  const above = isAgentId(by) ? (made.budgetId ?? by) : null;
  LedgerSql.setFrom(
    context.sql,
    self,
    amount === null && above !== null ? above : self,
    now,
  );
  if (amount !== null)
    move(
      context,
      [
        Ledger.moneyEntry({
          id: shareId(self),
          kind: "open",
          at: now,
          microUsd: amount,
          agentId: self,
          otherId: above,
          byId: by,
        }),
      ],
      now,
    );
}

/**
 * At an agent as it retires (tree-ops retire, in its transaction): what's left of its own budget goes to
 * the budget of the agent that made it, and whoever spent from it spends from that one. Other budgets
 * that gave it some hear it's over. What's left is people's first, as when a budget is taken away, and
 * goes there apart (Ledger.PEOPLES), since that one's books can't tell it from what they gave. A person's
 * agent keeps what's left, whoever gave it.
 */
function close(context: Account.Context, by: number | null, now: number): void {
  const books = LedgerSql.booksOf(context);
  const { self } = books;
  if (LedgerSql.from(context) !== self) return;
  const left = Ledger.leftOf(books);
  const id = "close:" + String(self);
  const ended = Ledger.moneyEntry({
    id,
    kind: "close",
    at: now,
    microUsd: -(left ?? 0),
    agentId: self,
    byId: by,
  });
  if (
    left !== null &&
    !audited(context, [ended], now, () => LedgerSql.append(context, ended))
  )
    return;
  const { creatorId } = BudgetOps.treeOf(context);
  const above = isAgentId(creatorId) ? creatorId : null;
  if (left !== null) leaveOthers(context, books, id, above, now);
  if (above === null) return;
  LedgerSql.setFrom(context.sql, self, above, now);
  if (left === null) return;
  const peoples = Math.min(
    Math.max(0, left),
    Ledger.partsOf(books).find((p) => p.from === null)?.microUsd ?? 0,
  );
  queueLand(context, above, {
    ...ended,
    microUsd: left - peoples,
    otherId: self,
  });
  if (peoples > 0)
    queueLand(context, above, {
      ...ended,
      id: Ledger.PEOPLES + id,
      kind: "transfer",
      microUsd: peoples,
      otherId: self,
    });
}

/**
 * Tell each budget that gave this agent some, but `except`, that none of it comes back: it counts what
 * this one still holds as gone.
 */
function leaveOthers(
  context: Account.Context,
  books: Ledger.Books,
  id: string,
  except: number | null,
  now: number,
): void {
  for (const { from } of Ledger.partsOf(books))
    if (from !== null && from !== except)
      queueLand(
        context,
        from,
        Ledger.moneyEntry({
          id: id + ":" + String(from),
          kind: "close",
          at: now,
          microUsd: 0,
          agentId: books.self,
          otherId: books.self,
        }),
      );
}

/** Where an agent's budget goes when it answers to another account (tree-ops rechain, adopt). */
interface Moving {
  readonly creatorId: number;
  /** Its old maker retired, so its money's other end went on too. */
  readonly retired: boolean;
  /** What it spends from now has a limit (limitedNow): moved to a person, it has one of its own, at nothing. */
  readonly limited: boolean;
}

/** Whether the budget this agent spends from has a limit, before it moves to a person (1 call or more). */
async function limitedNow(
  context: Account.Context,
  rid: string,
): Promise<boolean> {
  return (await BudgetSpendOps.standing(context, rid)).state.budget !== null;
}

/**
 * In the transaction that gives this agent another maker: its own money goes with it; with none, it
 * spends from its new maker's budget. Moved up to a person from under a limit, it's stopped until
 * they give it one: it never goes on unbounded because of who it answers to.
 */
function moveTo(context: Account.Context, to: Moving, now: number): void {
  const books = LedgerSql.booksOf(context);
  const { self } = books;
  const { sql } = context;
  const from = LedgerSql.from(context);
  const agent = isAgentId(to.creatorId);
  if (from === self && books.limited) {
    if (!to.retired)
      leaveOthers(context, books, "left:" + crypto.randomUUID(), null, now);
    return;
  }
  if (agent) {
    LedgerSql.setFrom(sql, self, to.creatorId, now);
    return;
  }
  if (from === self) return;
  LedgerSql.setFrom(sql, self, self, now);
  if (to.limited)
    move(
      context,
      [
        Ledger.moneyEntry({
          id: "open:" + crypto.randomUUID(),
          kind: "open",
          at: now,
          microUsd: 0,
          agentId: self,
        }),
      ],
      now,
    );
}

/** In the transaction that gives this agent its maker's new chain: a budget no longer above it isn't its own. */
function followChain(
  context: Account.Context,
  creatorId: number,
  chain: readonly number[],
  now: number,
): void {
  const self = context.entity.accountId;
  const from = LedgerSql.from(context);
  if (from !== self && !chain.includes(from))
    LedgerSql.setFrom(context.sql, self, creatorId, now);
}

export {
  close,
  construct,
  followChain,
  fund,
  fundable,
  give,
  handOn,
  land,
  limitedNow,
  moveTo,
  receive,
  receiveLand,
  remove,
  retired,
  setBudget,
  setTo,
  shareMaking,
  unshareMaking,
};
