// Taking back what a whole team hasn't spent, so everybody under an agent spends from its one budget
// (githost#1139): "they can spend $1,000 more in all, and then they stop".
//
// The top is that agent. A person presses, and it walks everyone under it from its own queue
// (`budget/gather`): STEP_PAGE agents a step, one call each. Each one's own budget is taken away as if
// by hand (BudgetMoneyOps.remove), and it names the agents it made. The top's number is set last:
//
// - From the top down. Taken from the bottom up, an agent could hand some out again to one that was
//   already done, out of a budget still its own. From the top, whatever is handed out later comes from
//   the top's, whose books show it (askStrays).
// - Once everything is back. An agent isn't done while money it gave back is on its way (`coming`), nor
//   the walk while the top counts some as handed to one. Lowered before, the top would have what came after
//   on top of its number.
// - What it may still spend, not a total: what's gone is counted as the number is set.
//
// Stopped at any point, the team can spend what it could before, and no more. One that doesn't answer is
// asked again by itself, and the number waits for it: GET /budget says so (Gather.View).
//
// Then each hears it, once (`tell`), which is also what has one that had run out go on. Nobody is told
// halfway, since what's left then is far more than what will be.
//
// An agent that moves, retires or is made meanwhile: a maker is always found before those it made, and
// they move only up, or to one beside their maker, which its maker names too. A retired one still names those
// it made. What it had goes to its maker, and it's `coming` until it's there.
//
// Interleaving: a step awaits its calls, and a press can land meanwhile. It raises the walk's `rev`, so
// the step writes nothing under an older one.
import { failureLine } from "@githost/lib/failure-line";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as SessionSql from "../session/session-sql.ts";
import * as StopOps from "../stop/stop-ops.ts";
import * as TreeSql from "../tree/tree-sql.ts";
import * as BudgetClient from "./budget-client.ts";
import * as BudgetMoneyOps from "./budget-money-ops.ts";
import * as BudgetOps from "./budget-ops.ts";
import * as BudgetToldOps from "./budget-told-ops.ts";
import * as Budget from "./budget.ts";
import * as GatherSql from "./gather-sql.ts";
import * as Gather from "./gather.ts";
import * as Ledger from "./ledger.ts";
import * as LedgerSql from "./ledger-sql.ts";

/** What one step may call: its agents, and nothing else. */
const STEP_COST = Gather.STEP_PAGE;

/** Money on its way is looked for again this much later, doubling up to the cap. */
const COMING_MS = 500;
/** A failed call is tried again after this, doubling up to the cap. */
const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 5 * 60_000;
/**
 * How often one that says it has nothing is asked again because the top still counts some as handed to it:
 * it may not have reached it yet. About two minutes in all.
 */
const MOST_AGAIN = 6;

const retryMs = (attempt: number, base = RETRY_BASE_MS): number =>
  Math.min(base * 2 ** Math.min(attempt, 12), RETRY_CAP_MS);

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** Whether a refusal answers the same however often it's asked: a 4xx, but a timeout or a throttle. */
const isFinal = (error: unknown): boolean =>
  error instanceof HttpError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408 &&
  error.status !== 429;

// ---- At the top

/** Queue the next step for when the next agent is due, or for now when none waits. In a transaction. */
function queueStep(context: Account.Context, failing?: true | "still"): void {
  const { sql, entity } = context;
  const walk = GatherSql.select(sql, entity.accountId);
  if (walk === undefined) return;
  QueueSql.ensure<Budget.GatherMessage>(
    sql,
    { type: "budget/gather" },
    {
      priority: Queue.PRIORITY_FOREGROUND,
      scheduled:
        GatherSql.nextDue(
          sql,
          entity.accountId,
          walk.phase === "take" ? ["ask"] : ["took", "ask", "kept"],
        ) ?? Date.now(),
      failing,
    },
  );
}

/**
 * PUT /budget with `takeBack`: everyone under this agent spends from its budget, which is `more` than
 * what's gone once what they haven't spent is back. By a person who may fund it. Pressed again while it
 * goes on, it starts over with the new number, whatever the budget is by now.
 */
async function start(
  access: Account.ContextAccess,
  body: Budget.SetMoreBody,
  now: number,
): Promise<Budget.SetAnswer> {
  const principal = AccountOps.principalOf(access);
  if (principal?.kind === "agent")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "A person takes back what a whole team hasn't spent. You can lower the budget of an agent you made by what you gave it",
    });
  await BudgetOps.requireFunder(access);
  if (principal === undefined) throw notFound();
  const { context } = access;
  const { sql, entity } = context;
  if (entity.retiredAt !== null) throw BudgetMoneyOps.retired();
  return AuditActs.byCaller(access, now, (): Budget.SetAnswer => {
    const state = Ledger.stateOf(LedgerSql.booksOf(context));
    if (state.budget !== body.was && !GatherSql.isTaking(sql, entity.accountId))
      return { set: false, state };
    GatherSql.press(sql, entity.accountId, {
      more: body.more,
      by: {
        id: principal.id,
        login: principal.login,
        admin: access.admitted.onlyAsAdmin,
      },
      at: now,
      cause: AuditSql.currentCause(sql),
    });
    queueStep(context);
    return {
      set: true,
      state,
      floor: false,
      back: 0,
      resumed: false,
      gathering: true,
    };
  });
}

/**
 * A person set this budget by hand, or took it away, while the rest was being taken back: theirs is
 * the last word. Those already asked hear how it stands. In the caller's transaction.
 */
function callOff(context: Account.Context, now: number): void {
  const { sql, entity } = context;
  if (!GatherSql.isTaking(sql, entity.accountId)) return;
  GatherSql.tell(
    sql,
    entity.accountId,
    Ledger.leftOf(LedgerSql.booksOf(context)),
    now,
  );
  queueStep(context);
}

/** The budget/gather message (must not be lost; never throws): the next agents that are due, and what follows. */
async function step(context: Account.Context): Promise<void> {
  const { sql, entity, storage } = context;
  const walk = GatherSql.select(sql, entity.accountId);
  if (walk === undefined) return;
  if (walk.phase === "take" && entity.retiredAt !== null)
    // Its budget went on to its maker's, and those under it with that.
    storage.transactionSync(() => {
      GatherSql.tell(sql, entity.accountId, null, Date.now());
      queueStep(context);
    });
  else if (walk.phase === "take") await takeSome(context, walk);
  else await tellSome(context, walk);
}

/** Has the top handed `agentId` some that it still counts as out? */
const isOut = (books: Ledger.Books, agentId: number): boolean =>
  (books.shares.get(agentId)?.net ?? 0) < 0;

/** Ask the agents that are due for what they have left; once there's nobody to ask, set the number. */
async function takeSome(
  context: Account.Context,
  walk: Gather.Walk,
): Promise<void> {
  const { sql, entity, storage } = context;
  const { accountId } = entity;
  const due = GatherSql.due(
    sql,
    accountId,
    "ask",
    Date.now(),
    Gather.STEP_PAGE,
  );
  const access = await BudgetOps.budgetAccess(
    context,
    accountId,
    crypto.randomUUID(),
  );
  const { by, at, cause } = walk;
  const root = {
    id: accountId,
    ownerId: entity.type === "Bot" ? entity.ownerId : null,
  };
  const asks = await Promise.allSettled(
    due.map((m) =>
      BudgetClient.gather(
        access,
        { accountId: m.memberId },
        { root, by, at, after: m.after, cause },
      ),
    ),
  );
  const now = Date.now();
  let isFailing = false;
  storage.transactionSync(() => {
    // Pressed or called off meanwhile: this one's answers are for nobody.
    if (GatherSql.select(sql, accountId)?.rev !== walk.rev) return;
    const books = LedgerSql.booksOf(context);
    for (const [i, m] of due.entries()) {
      const ask = asks[i];
      if (ask === undefined) continue;
      if (ask.status === "fulfilled") {
        const { login, state, made, next } = ask.value;
        GatherSql.add(sql, accountId, made, now);
        const waits = next === null && state === "coming";
        GatherSql.answered(sql, accountId, m.memberId, {
          state: next !== null || state === "coming" ? "ask" : state,
          login,
          after: next ?? made.at(-1) ?? m.after,
          dueAt: waits ? now + retryMs(m.attempt, COMING_MS) : now,
          attempt: waits ? m.attempt + 1 : 0,
        });
      } else if (!isFinal(ask.reason)) {
        console.error(
          failureLine(`budget/gather: ${String(m.memberId)}`, ask.reason),
        );
        isFailing = true;
        GatherSql.failed(
          sql,
          accountId,
          m.memberId,
          ask.reason instanceof HttpError
            ? ask.reason.message
            : "It didn't answer",
          now + retryMs(m.attempt),
        );
      } else if (!isOut(books, m.memberId))
        GatherSql.drop(sql, accountId, m.memberId);
      // Being made, or moved away: the top hears that nobody has it, or that it went along.
      else if (m.again < MOST_AGAIN)
        GatherSql.askAgain(sql, accountId, m.memberId, now + retryMs(m.again));
      else
        GatherSql.answered(sql, accountId, m.memberId, {
          state: "kept",
          login: m.login ?? "",
          after: 0,
          dueAt: now,
          attempt: 0,
        });
    }
  });
  storage.transactionSync(() => {
    const current = GatherSql.select(sql, accountId);
    if (
      current?.phase === "take" &&
      entity.retiredAt === null &&
      GatherSql.nextDue(sql, accountId, ["ask"]) === undefined
    ) {
      askStrays(context, now);
      if (GatherSql.nextDue(sql, accountId, ["ask"]) === undefined)
        setNumber(context, current, now);
    }
    // One that didn't answer is come back to, so the walk is failing until it's through.
    queueStep(context, isFailing ? true : "still");
  });
}

/**
 * Everyone has answered. Whoever the top still counts as holding some is asked again: it was handed that
 * since, or is only being made. In a transaction.
 */
function askStrays(context: Account.Context, now: number): void {
  const { sql, entity } = context;
  const books = LedgerSql.booksOf(context);
  for (const [agentId] of books.shares) {
    if (!isOut(books, agentId)) continue;
    const m = GatherSql.selectMember(sql, entity.accountId, agentId);
    if (m === undefined) GatherSql.add(sql, entity.accountId, [agentId], now);
    else if (m.state === "took" && m.again < MOST_AGAIN)
      GatherSql.askAgain(
        sql,
        entity.accountId,
        agentId,
        now + retryMs(m.again),
      );
  }
}

/** It's all back: the budget is what's gone and what they may spend, and they hear. In a transaction. */
function setNumber(
  context: Account.Context,
  walk: Gather.Walk,
  now: number,
): void {
  AuditActs.following(
    context,
    now,
    "budget-moved",
    () => {
      BudgetMoneyOps.setTo(
        context,
        {
          by: walk.by.id,
          as: "person",
          stopped: false,
          title: ({ budget }, left) =>
            "Budget: set to " +
            Budget.usd(budget ?? 0) +
            ", for you and everyone under you" +
            leftIn(left),
        },
        { more: walk.more },
        now,
      );
      GatherSql.tell(
        context.sql,
        context.entity.accountId,
        Ledger.leftOf(LedgerSql.booksOf(context)),
        now,
      );
    },
    walk.cause,
  );
}

const leftIn = (left: number): string =>
  left > 0
    ? ", " + Budget.usdDown(left) + " left to share"
    : ". It's spent, so nothing more is sent to the model until it's raised. Save your work now";

/** Tell the next agents what they spend from now, and forget each that heard; with none left, it's over. */
async function tellSome(
  context: Account.Context,
  walk: Gather.Walk,
): Promise<void> {
  const { sql, entity, storage } = context;
  const { accountId, login } = entity;
  const started = Date.now();
  const due = (["took", "ask", "kept"] as const)
    .flatMap((state) =>
      GatherSql.due(sql, accountId, state, started, Gather.STEP_PAGE),
    )
    .slice(0, Gather.STEP_PAGE);
  const access = await BudgetOps.budgetAccess(
    context,
    accountId,
    crypto.randomUUID(),
  );
  const told = await Promise.allSettled(
    due.map((m) =>
      BudgetClient.gathered(
        access,
        { accountId: m.memberId },
        {
          root: { id: accountId, login },
          by: walk.by.id,
          left: walk.toldLeft,
          at: walk.toldAt ?? started,
        },
      ),
    ),
  );
  const now = Date.now();
  let isFailing = false;
  storage.transactionSync(() => {
    if (GatherSql.select(sql, accountId)?.rev === walk.rev) {
      for (const [i, m] of due.entries()) {
        const t = told[i];
        if (t === undefined) continue;
        if (t.status === "fulfilled" || isFinal(t.reason)) {
          GatherSql.drop(sql, accountId, m.memberId);
          continue;
        }
        console.error(
          failureLine(`budget/gathered: ${String(m.memberId)}`, t.reason),
        );
        isFailing = true;
        GatherSql.failed(
          sql,
          accountId,
          m.memberId,
          "It didn't answer",
          now + retryMs(m.attempt),
        );
      }
      if (
        GatherSql.nextDue(sql, accountId, ["took", "ask", "kept"]) === undefined
      )
        GatherSql.end(sql, accountId);
    }
    queueStep(context, isFailing ? true : "still");
  });
}

// ---- At each agent

/**
 * May whoever pressed take this agent's budget? Of the top's owner, whoever may at the top may here. Of
 * another's, this one judges them itself (1 call).
 */
async function mayTake(
  access: Account.ContextAccess,
  { root, by }: Gather.TakeBody,
): Promise<boolean> {
  if (by.admin || access.context.entity.ownerId === root.ownerId) return true;
  const [found] = await StopOps.standingsOf(access, [
    { id: by.id, login: by.login, kind: "user" },
  ]);
  return found !== undefined && found !== null;
}

/**
 * POST /budget/gather, at an agent under the top: its own budget is taken away, quietly, and it names a
 * page of the agents it made. Asked again, it says whether what it gave back has arrived. One that has moved
 * out from under the top is 404, once nothing of its is on the way. It keeps a budget that whoever pressed may
 * not take, or that a person gave it since they pressed; those under it spend from that, so they aren't named.
 */
async function take(
  access: Account.ContextAccess,
  body: Gather.TakeBody,
  now: number,
): Promise<Gather.Taken> {
  const { root, by, at, after, cause } = body;
  BudgetOps.requireBudgetOf(access, root.id);
  const { context } = access;
  const { sql } = context;
  const { chain } = BudgetOps.treeOf(context);
  const may = await mayTake(access, body);
  // After the await: the agent and its budget as they stand now.
  const { entity } = context;
  const isUnder = chain.includes(root.id);
  const { login } = entity;
  const isOwn = (): boolean =>
    LedgerSql.from(context) === entity.accountId &&
    LedgerSql.booksOf(context).limited;
  if (isUnder && entity.retiredAt === null && isOwn()) {
    const isGivenSince =
      LedgerSql.booksOf(context).byPerson && LedgerSql.fromSince(context) > at;
    if (!may || isGivenSince)
      return { login, state: "kept", made: [], next: null };
    AuditActs.following(
      context,
      now,
      "budget-moved",
      () => {
        BudgetMoneyOps.remove(context, { by: by.id, as: "person" }, now, true);
      },
      cause,
    );
  }
  const isComing = QueueSql.pending(sql, "budget/land");
  if (!isUnder && !isComing) throw notFound();
  const made = isUnder
    ? TreeSql.pageChildren(sql, after, Gather.MADE_PAGE)
    : [];
  return {
    login,
    state: isComing ? "coming" : "took",
    made,
    next: made.length === Gather.MADE_PAGE ? (made.at(-1) ?? null) : null,
  };
}

/**
 * POST /budget/gathered, at an agent under the top: it hears that it spends from the top's budget, and
 * what there is to share, where it's at work or waits for money, which is what wakes it. One with a
 * budget of its own has nothing to hear.
 */
function heard(
  access: Account.ContextAccess,
  { root, by, left, at }: Gather.ToldBody,
): void {
  BudgetOps.requireBudgetOf(access, root.id);
  const { context } = access;
  const { sql, entity } = context;
  if (
    entity.type !== "Bot" ||
    entity.retiredAt !== null ||
    LedgerSql.from(context) === entity.accountId
  )
    return;
  const goes = left === null || left > 0;
  context.storage.transactionSync(() => {
    if (goes) SessionSql.setHeld(sql, entity.accountId, null);
    BudgetToldOps.moved(context);
    if (BudgetOps.isUp(context) || (goes && BudgetOps.waitsOnBudget(context)))
      BudgetOps.noteTell(context, {
        to: entity.accountId,
        news: goes ? "funded" : "lowered",
        by,
        title:
          left === null
            ? "Budget: you have none of your own now, and spend from the one above you"
            : "Budget: you and everyone under " +
              root.login +
              " spend from its budget now" +
              leftIn(left),
        at,
      });
  });
}

export { STEP_COST, callOff, heard, start, step, take };
