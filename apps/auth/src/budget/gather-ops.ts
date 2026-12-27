// Taking back what a whole team hasn't spent, so everybody under an agent spends from its one budget
// (githost#1139): "they can spend $1,000 more in all, and then they stop".
//
// The top is that agent. A person presses, and it walks everyone under it from its own queue
// (`budget/gather`): STEP_PAGE agents a step, one call each. Each one's own budget is taken away as if
// by hand (BudgetMoneyOps.remove), and it names the agents it made. The top's number is set last:
//
// - From the top down. Taken from the bottom up, an agent could hand some out again to one that was
//   already done, out of a budget still its own. From the top, whatever is handed out later comes from
//   the top's, whose books show it. And one's own is back before those it made are asked (take), or the
//   top would count as spent what came back.
// - Once everything is back. An agent isn't done while money it gave is on its way (`coming`), and whoever
//   that was for is asked again once it has landed (GatherSql.owe). Nor is it while its books, or the top's,
//   count some as handed to one, which may only be being made: that one is asked again, MOST_AGAIN times
//   (isBack). Lowered before, the top would have what came after on top of its number.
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

/** Money on its way is looked for again this much later, doubling up to COMING_CAP_MS. */
const COMING_MS = 250;
/** Somebody may be watching, so it's at most this while it's new; after COMING_TRIES, about a minute, it doubles again. */
const COMING_CAP_MS = 5_000;
const COMING_TRIES = 16;
/** A failed call is tried again after this, doubling up to the cap. */
const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 5 * 60_000;
/**
 * How often one that has nothing, or isn't there, is asked again because a budget still counts some as
 * handed to it. About two minutes in all; then the number is set without it, and whoever pressed hears so.
 */
const MOST_AGAIN = 6;
/** Whoever pressed may have put it away: after this long, a notice says that it isn't done. */
const LATE_MS = 10 * 60_000;
/** One waited for is named after this many tries: about eight seconds. */
const SAY_AFTER = 4;

const retryMs = (attempt: number): number =>
  Math.min(RETRY_BASE_MS * 2 ** Math.min(attempt, 12), RETRY_CAP_MS);

const comingMs = (attempt: number): number =>
  attempt < COMING_TRIES
    ? Math.min(COMING_MS * 2 ** attempt, COMING_CAP_MS)
    : retryMs(attempt - COMING_TRIES + 1);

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

/** Queue the next step for when the next agent is due, or for `none` when none is. In a transaction. */
function queueStep(
  context: Account.Context,
  failing?: true | "still",
  none = Date.now(),
): void {
  const { sql, entity } = context;
  const walk = GatherSql.select(sql, entity.accountId);
  if (walk === undefined || walk.phase === "short") return;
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
        ) ?? none,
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
    const last = GatherSql.select(sql, entity.accountId);
    if (last !== undefined)
      settleLate(context, last, "a new number was asked for since", now);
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
function callOff(
  context: Account.Context,
  now: number,
  why = "you or somebody else set its budget since",
): void {
  const { sql, entity } = context;
  const walk = GatherSql.select(sql, entity.accountId);
  if (walk !== undefined) GatherSql.clearShort(sql, entity.accountId);
  if (walk?.phase !== "take") return;
  settleLate(context, walk, why, now);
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
  if (walk === undefined || walk.phase === "short") return;
  if (walk.phase === "take" && entity.retiredAt !== null)
    // Its budget went on to its maker's, and those under it with that.
    storage.transactionSync(() => {
      settleLate(
        context,
        walk,
        "it has retired, so nothing is set",
        Date.now(),
      );
      GatherSql.tell(sql, entity.accountId, null, Date.now());
      queueStep(context);
    });
  else if (walk.phase === "take") await takeSome(context, walk);
  else await tellSome(context, walk);
}

/** Whom money that left here is still on its way to. */
const sendingTo = ({ sql, entity }: Account.Context): number[] => [
  ...new Set(
    QueueSql.messages<Budget.LandMessage>(sql, "budget/land")
      .map(({ to }) => to)
      .filter((to) => to !== entity.accountId),
  ),
];

/** Whom these books still count as holding some, and how much. */
const outOf = (books: Ledger.Books): Gather.Out[] =>
  [...books.shares]
    .filter(([id, { net }]) => net < 0 && id !== books.self)
    .map(([id, { net }]) => ({ id, microUsd: -net }));

/**
 * Whether there's nothing more to wait for of what one is counted as holding: it keeps its budget, or has
 * been asked often enough. If there is, one that had answered is asked again. In a transaction.
 */
function isBack(
  context: Account.Context,
  out: Gather.Out,
  now: number,
): boolean {
  const { sql, entity } = context;
  const { accountId } = entity;
  if (out.id === accountId) return true;
  const m = GatherSql.selectMember(sql, accountId, out.id);
  if (m === undefined) {
    GatherSql.add(sql, accountId, [out.id], now);
    return false;
  }
  if (m.state !== "took") return m.state === "kept";
  if (m.again < MOST_AGAIN) {
    GatherSql.askAgain(sql, accountId, out.id, now + retryMs(m.again));
    return false;
  }
  GatherSql.without(sql, accountId, out);
  return true;
}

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
    for (const [i, m] of due.entries()) {
      const ask = asks[i];
      if (ask === undefined) continue;
      if (ask.status === "fulfilled") {
        const { login, state, made, out, next } = ask.value;
        GatherSql.add(sql, accountId, made, now);
        const waits =
          state === "coming" ||
          out.filter((o) => !isBack(context, o, now)).length > 0;
        GatherSql.answered(sql, accountId, m.memberId, {
          state: waits || next !== null ? "ask" : state,
          login,
          // The same page again until it's all back.
          after: waits ? m.after : (next ?? m.after),
          dueAt: waits ? now + comingMs(m.attempt) : now,
          attempt: waits ? m.attempt + 1 : 0,
          why:
            waits && m.attempt >= SAY_AFTER
              ? state === "coming"
                ? "Money it gave back or handed on hasn't arrived yet"
                : "An agent it gave some to hasn't given it back yet"
              : null,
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
      }
      // It isn't there, or isn't under here. Whoever counts some as handed to it has it asked again: it may
      // only be being made.
      else
        GatherSql.answered(sql, accountId, m.memberId, {
          state: "took",
          login: null,
          after: 0,
          dueAt: now,
          attempt: 0,
          why: null,
        });
    }
    // After every answer, since one may have come before the money the other sent it.
    for (const [i, { memberId }] of due.entries()) {
      const ask = asks[i];
      if (ask?.status === "fulfilled" && ask.value.state === "coming") {
        const sending = ask.value.sending.filter((id) => id !== accountId);
        GatherSql.add(sql, accountId, sending, now);
        GatherSql.owe(sql, accountId, memberId, sending);
      } else if (ask?.status === "fulfilled" || isFinal(ask?.reason))
        GatherSql.landed(sql, accountId, memberId, now);
    }
  });
  storage.transactionSync(() => {
    const current = GatherSql.select(sql, accountId);
    const isAsking = (): boolean =>
      GatherSql.nextDue(sql, accountId, ["ask"]) !== undefined;
    let isSending = false;
    if (current?.phase === "take" && entity.retiredAt === null) {
      // The top's own is no different: some it handed on may still be on its way. Marked at every step, since
      // it may land before the last of them has answered.
      const sending = sendingTo(context);
      isSending = sending.length > 0;
      if (isSending) {
        GatherSql.add(sql, accountId, sending, now);
        GatherSql.owe(sql, accountId, accountId, sending);
      } else GatherSql.landed(sql, accountId, accountId, now);
      if (!isSending && !isAsking()) {
        // Whoever was handed some of the top's since they answered, or is only being made.
        for (const out of outOf(LedgerSql.booksOf(context)))
          isBack(context, out, now);
        if (!isAsking()) setNumber(context, current, now);
      }
      if (
        !current.late &&
        now - current.at > LATE_MS &&
        GatherSql.isTaking(sql, accountId)
      )
        sayLate(context, current, now);
    }
    // One that didn't answer is come back to, so the walk is failing until it's through.
    queueStep(
      context,
      isFailing ? true : "still",
      isSending ? now + RETRY_BASE_MS : now,
    );
  });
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
      sayMissing(context, walk, now);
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

/** It isn't done long after it was asked for: whoever pressed hears so, once, since they may count on it. In a transaction. */
function sayLate(
  context: Account.Context,
  walk: Gather.Walk,
  now: number,
): void {
  const { sql, entity } = context;
  const waits = GatherSql.view(sql, entity.accountId)?.silent[0]?.login;
  GatherSql.setLate(sql, entity.accountId, true);
  BudgetOps.noteTell(context, {
    to: walk.by.id,
    news: "lowered",
    by: null,
    title:
      `The ${Budget.usd(walk.more)} for ${entity.login} and everyone under it isn't set yet: ` +
      `${waits ?? "one of them"} hasn't given back what it has, and githost keeps trying. ` +
      "Until then they can spend what they could before, unless you stop them",
    at: now,
  });
}

/** Whoever heard that it's taking long has nothing to look at any more. In a transaction. */
function settleLate(
  context: Account.Context,
  walk: Gather.Walk,
  why: string,
  now: number,
): void {
  const { sql, entity } = context;
  if (!walk.late) return;
  GatherSql.setLate(sql, entity.accountId, false);
  BudgetOps.noteTell(context, {
    to: walk.by.id,
    news: "settled",
    by: null,
    title: `The ${Budget.usd(walk.more)} for ${entity.login} and everyone under it: ${why}`,
    at: now,
  });
}

/** The number was set without some that didn't come back: whoever pressed hears how much, and GET /budget says it. In a transaction. */
function sayMissing(
  context: Account.Context,
  walk: Gather.Walk,
  now: number,
): void {
  const { sql, entity } = context;
  const short = GatherSql.missing(sql, entity.accountId);
  const { microUsd, agents, login } = short;
  if (microUsd <= 0) {
    settleLate(context, walk, "it's set now", now);
    return;
  }
  GatherSql.setShort(sql, entity.accountId, short);
  // This takes the place of what it said when it took long, on the same line.
  GatherSql.setLate(sql, entity.accountId, false);
  BudgetOps.noteTell(context, {
    to: walk.by.id,
    news: "lowered",
    by: null,
    title:
      `${entity.login} and everyone under it may spend ${Budget.usd(walk.more)} more, and up to ` +
      `${Budget.usd(microUsd)} on top: it was handed to ` +
      (agents === 1 ? (login ?? "one of them") : `${String(agents)} of them`) +
      " and couldn't be taken back",
    at: now,
  });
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
 * out from under the top is 404, once nothing of its is on the way. With them it says who its books still count
 * as holding some (outOf). It keeps a budget that whoever pressed may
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
      return {
        login,
        state: "kept",
        made: [],
        sending: [],
        out: [],
        next: null,
      };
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
  // One asked for here before would give it a budget at its end, on top of the number set above, whether it had
  // one of its own or not. One asked for since is the last word, as a budget given since is.
  const walk = GatherSql.select(sql, entity.accountId);
  if (isUnder && may && walk !== undefined && walk.at <= at)
    context.storage.transactionSync(() => {
      callOff(context, now, "a number set above it covers it now");
    });
  const isComing = QueueSql.pending(sql, "budget/land");
  if (!isUnder && !isComing) throw notFound();
  // Those it made only once its own is back: theirs would land first, and the top's books, which can't tell
  // that it came out of this one's, would count it as new money, and as spent once this one's is back.
  if (isComing)
    return {
      login,
      state: "coming",
      made: [],
      sending: sendingTo(context).slice(0, Gather.MADE_PAGE),
      out: [],
      next: null,
    };
  const made = TreeSql.pageChildren(sql, after, Gather.MADE_PAGE);
  const next = made.length === Gather.MADE_PAGE ? (made.at(-1) ?? null) : null;
  // With the last page, those it didn't make or that moved: seldom any, so a page of them is enough.
  const others: Gather.Out[] = [];
  const out = outOf(LedgerSql.booksOf(context)).filter((o) => {
    if (made.includes(o.id)) return true;
    if (
      next === null &&
      others.length < Gather.MADE_PAGE &&
      !TreeSql.hasChild(sql, o.id)
    )
      others.push(o);
    return false;
  });
  return {
    login,
    state: "took",
    made,
    sending: [],
    out: [...out, ...others],
    next,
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
    // It moved away since.
    !BudgetOps.treeOf(context).chain.includes(root.id) ||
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
