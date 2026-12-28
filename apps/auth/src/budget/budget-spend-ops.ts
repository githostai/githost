// Asking a budget before a call to Claude, and writing to it what the call cost.
//
// A budget belongs to one agent and covers the agents under it (ledger.ts). Each agent keeps whose
// budget it spends from (LedgerSql.from), so a call asks one question of one ledger: is anything left?
// If there is, the call goes as its client wrote it, and its cost is written there when it's known, so
// calls that run at once can pass the number by what they cost, and nothing stops short of it.
//
// What an agent kept can be out of date: the budget's agent retired, or an agent between them was
// given a share of its own. Whoever is asked knows better, and answers who to ask instead; the agent
// asks them, and keeps the one that answered.
//
// What a call cost is added to what's there, never written as a row of its own. Spent from its own budget,
// it's added to that ledger's entry for the day, session, goal, rule and model. Spent from one above, it's
// added to a running total here (Ledger.Run), and that budget is sent the whole total and keeps the
// larger. So a total that didn't get there goes with the next, or within five minutes with budget/told,
// and one sent twice changes nothing. A budget that says who to ask instead says what it has of each total
// too, and only the rest goes on to the other.
import { failureLine } from "@githost/lib/failure-line";
import { choiceBeyond } from "@githost/lib/start-limits";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import type * as Client from "../client.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as SessionSql from "../session/session-sql.ts";
import * as UsageCauseOps from "../usage/usage-cause-ops.ts";
import * as UsageGoalOps from "../usage/usage-goal-ops.ts";
import * as BudgetClient from "./budget-client.ts";
import * as BudgetLowOps from "./budget-low-ops.ts";
import * as BudgetMoneyOps from "./budget-money-ops.ts";
import * as BudgetOps from "./budget-ops.ts";
import * as BudgetToldOps from "./budget-told-ops.ts";
import * as Budget from "./budget.ts";
import * as Ledger from "./ledger.ts";
import * as LedgerSql from "./ledger-sql.ts";

const unreachable = (): HttpError =>
  new HttpError({
    status: 503,
    type: "budget-unreachable",
    message: "This agent's budget can't be read right now; try again shortly",
  });

type Asked<A> =
  | { readonly at: number; readonly answer: A }
  /** This agent has its own share there, opened by this entry: it's the one to ask. */
  | { readonly at: "here"; readonly open: Ledger.Entry | undefined };

/** Ask `to`, and whoever it says to ask instead, as this agent or one it's making (1 call each). */
async function follow<A extends object>(
  context: Account.Context,
  rid: string,
  to: number,
  ask: (
    access: Client.AccountAccess,
    ref: Account.Ref,
  ) => Promise<A | Budget.Ask>,
  {
    self = context.entity.accountId,
    most = Budget.MAX_PASSES,
  }: {
    readonly self?: number | undefined;
    readonly most?: number | undefined;
  } = {},
): Promise<Asked<A>> {
  const access = await BudgetOps.budgetAccess(context, self, rid);
  let at = to;
  for (let passes = 0; passes < most; passes++) {
    const answer = await ask(access, { accountId: at });
    if (!("ask" in answer)) return { at, answer };
    if (answer.ask === self) return { at: "here", open: answer.open };
    at = answer.ask;
  }
  throw unreachable();
}

/**
 * As follow, from the budget this agent spends from, keeping the one that answered as its own from now
 * on, or the last it was sent to, so the next try goes on from there. undefined: the one to ask is this agent itself, whose own share has landed if it hadn't.
 */
async function askBudget<A extends object>(
  context: Account.Context,
  rid: string,
  ask: Parameters<typeof follow<A>>[3],
  most = Budget.MAX_PASSES,
): Promise<{ readonly at: number; readonly answer: A } | undefined> {
  const from = LedgerSql.from(context);
  const self = context.entity.accountId;
  if (from === self) return undefined;
  let at = from;
  // After an await: only if it still spends from the one it started at.
  const stands = (): boolean => LedgerSql.from(context) === from;
  const keep = (): void => {
    if (at !== from && stands())
      LedgerSql.setFrom(context.sql, self, at, Date.now());
  };
  const asked = await follow<A>(
    context,
    rid,
    from,
    async (access, ref) => {
      at = ref.accountId;
      const answer = await ask(access, ref);
      if ("ask" in answer && answer.ask !== self) at = answer.ask;
      return answer;
    },
    { most },
  ).catch((error: unknown) => {
    keep();
    throw error;
  });
  if (asked.at !== "here") {
    keep();
    return { at: asked.at, answer: asked.answer };
  }
  const { open } = asked;
  if (stands()) context.storage.transactionSync(() => landShare(context, open));
  return undefined;
}

/**
 * This agent's own share, as the budget above says it, in the caller's transaction. One that closed as the
 * agent retired, or was taken away, isn't opened again: the budget above hasn't heard yet, and takes
 * what's spent once it has.
 */
function landShare(
  context: Account.Context,
  open: Ledger.Entry | undefined,
): void {
  if (
    open === undefined ||
    LedgerSql.booksOf(context).closedAt !== null ||
    // It had this one, so it's over: an "own:" names the entry that gave it one.
    LedgerSql.selectEntry(context, open.id.replace(/^own:/, "")) !== undefined
  )
    throw unreachable();
  BudgetMoneyOps.receive(context, open, Date.now());
}

/** What entries cost, added up (spends are negative). */
const sumOf = (entries: readonly Ledger.Entry[]): number =>
  entries.reduce((sum, e) => sum + e.microUsd, 0);

const NO_USE: Budget.Use = { microUsd: 0, uncached: 0, cached: 0, output: 0 };

const plus = (a: Budget.Use, b: Budget.Use): Budget.Use => ({
  microUsd: a.microUsd + b.microUsd,
  uncached: a.uncached + b.uncached,
  cached: a.cached + b.cached,
  output: a.output + b.output,
});

/** How this budget stands, to `agentId`. */
function standingHere(
  context: Account.Context,
  agentId: number,
): Budget.Standing {
  const books = LedgerSql.booksOf(context);
  const { lowered } = books;
  return {
    budgetId: books.self,
    state: Ledger.stateOf(books),
    spentAt: Ledger.spentAt(books),
    used: Ledger.usedBy(books, agentId).reduce<Budget.Use>(
      plus,
      carriedUse(context, books, agentId),
    ),
    lowered:
      lowered === null || lowered.byId === null
        ? null
        : { by: lowered.byId, at: lowered.at },
  };
}

/**
 * What `agentId` spent from here on the days closed: read by key the first time it's asked after a wake,
 * and kept with the books.
 */
function carriedUse(
  context: Account.Context,
  books: Ledger.Books,
  agentId: number,
): Budget.Use {
  const held = books.carried.get(agentId);
  if (held !== undefined) return held;
  const use = LedgerSql.selectCarried(
    context.sql,
    books.self,
    agentId,
    "model",
  ).reduce<Budget.Use>((sum, c) => plus(sum, use4(c)), NO_USE);
  books.carried.set(agentId, use);
  return use;
}

/** How the budget this agent spends from stands, its own or one above it (1 call each, at most `most`). */
async function standing(
  context: Account.Context,
  rid: string,
  most?: number,
): Promise<Budget.Standing> {
  const self = context.entity.accountId;
  const { chain } = BudgetOps.treeOf(context);
  const asked = await askBudget<Budget.Standing>(
    context,
    rid,
    (access, ref) =>
      BudgetClient.askBelow(access, ref, { agentId: self, chain }),
    most,
  );
  return asked === undefined ? standingHere(context, self) : asked.answer;
}

/**
 * Whose budget it would spend from now, for whoever reads its own (1 call for each passed on to; none with
 * its own). What it last spent from may have gone on since, and only its next spend writes that down. One
 * that can't be reached: that last one.
 */
async function payerOf(context: Account.Context, rid: string): Promise<number> {
  const from = LedgerSql.from(context);
  const { accountId: self, retiredAt } = context.entity;
  if (from === self || retiredAt !== null) return from;
  const { chain } = BudgetOps.treeOf(context);
  try {
    const { at } = await follow<Budget.Standing>(
      context,
      rid,
      from,
      (access, ref) =>
        BudgetClient.askBelow(access, ref, { agentId: self, chain }),
    );
    return at === "here" ? self : at;
  } catch (error) {
    console.error(failureLine(`budget: whose ${String(self)} uses`, error));
    return from;
  }
}

/** A budget's standing as it was asked, read again when it's this agent's own: no call. */
const again = (
  context: Account.Context,
  was: Budget.Standing,
): Budget.Standing =>
  was.budgetId === context.entity.accountId
    ? standingHere(context, was.budgetId)
    : was;

/**
 * Who to ask instead of this account: it spends from another's budget itself, or its budget went on
 * when it retired.
 */
function passesOn(context: Account.Context): Budget.Ask | undefined {
  const from = LedgerSql.from(context);
  return from === context.entity.accountId ? undefined : { ask: from };
}

/** The asker, or an agent between it and this one, that has a share of its own. */
function nearer(
  context: Account.Context,
  asker: Budget.BelowBody,
): Budget.Ask | undefined {
  const books = LedgerSql.booksOf(context);
  for (const id of [asker.agentId, ...asker.chain]) {
    if (id === books.self) return undefined;
    const open = books.shares.get(id)?.open ?? null;
    if (open === null) continue;
    return id === asker.agentId
      ? {
          ask: id,
          open: { ...open, microUsd: -open.microUsd, otherId: books.self },
        }
      : { ask: id };
  }
  return undefined;
}

/** POST /budget/below/ask: how this budget stands, or who to ask instead. */
function askBelow(
  access: Account.ContextAccess,
  body: Budget.BelowBody,
): Budget.BelowAnswer {
  BudgetOps.requireBudgetOf(access, body.agentId);
  const { context } = access;
  return (
    passesOn(context) ??
    nearer(context, body) ??
    standingHere(context, body.agentId)
  );
}

/** The four counts alone. */
const use4 = ({
  microUsd,
  uncached,
  cached,
  output,
}: Budget.Use): Budget.Use => ({
  microUsd,
  uncached,
  cached,
  output,
});

/** The entry here of a running total of `agentId`'s. */
const runEntry = (agentId: number, run: Ledger.Run): string =>
  Ledger.CLOSED + "run:" + String(agentId) + ":" + run.id;

/** What a total has beyond `had`: nothing is ever taken off. */
const beyond = (run: Budget.Use, had: Budget.Use): Budget.Use => ({
  microUsd: Math.max(0, run.microUsd - had.microUsd),
  uncached: Math.max(0, run.uncached - had.uncached),
  cached: Math.max(0, run.cached - had.cached),
  output: Math.max(0, run.output - had.output),
});

const isNothing = (u: Budget.Use): boolean =>
  u.microUsd === 0 && u.uncached === 0 && u.cached === 0 && u.output === 0;

/** What this ledger has of a running total. */
function hadOf(
  context: Account.Context,
  agentId: number,
  run: Ledger.Run,
): Budget.Use {
  const e = LedgerSql.selectEntry(context, runEntry(agentId, run));
  return e === undefined ? NO_USE : use4({ ...e, microUsd: -e.microUsd });
}

/** `use` of a running total, as an entry: spent by `agentId`, the last of it at the total's last. */
const entryOf = (
  agentId: number,
  run: Ledger.Run,
  use: Budget.Use,
): Ledger.Entry => ({
  id: run.id,
  kind: "spend",
  at: run.lastAt,
  agentId,
  otherId: null,
  byId: null,
  session: run.session,
  goal: run.goal,
  rule: run.rule,
  model: run.model,
  uncached: use.uncached,
  cached: use.cached,
  output: use.output,
  microUsd: -use.microUsd,
});

/** POST /budget/below/spend: what an agent spent from this budget, or who takes it instead. */
function spendBelow(
  access: Account.ContextAccess,
  body: Budget.BelowSpendBody,
  now: number,
): Budget.BelowSpendAnswer {
  BudgetOps.requireBudgetOf(access, body.agentId);
  const { context } = access;
  const { agentId, chain } = body;
  const on =
    passesOn(context) ?? (body.letGo ? undefined : nearer(context, body));
  const had = body.runs.map((run) => hadOf(context, agentId, run));
  if (on !== undefined)
    return {
      ...on,
      had: body.runs.map(({ id }, i) => ({ ...(had[i] ?? NO_USE), id })),
    };
  const more = body.runs.flatMap((run, i) => {
    const use = beyond(run, had[i] ?? NO_USE);
    return isNothing(use)
      ? []
      : [
          {
            id: runEntry(agentId, run),
            since: run.at,
            e: entryOf(agentId, run, use),
          },
        ];
  });
  if (more.length > 0)
    context.storage.transactionSync(() => add(context, more, chain, now));
  return standingHere(context, agentId);
}

/** How long after a call its cost may still come and count when it was: later, it counts as it comes. */
const LATE_MS = Ledger.DAY_MS;
/** How long a spend stays by itself before it's closed into its day: past any retry of it. */
const CLOSE_AFTER_MS = 2 * Ledger.DAY_MS;

/** When a call counts. */
const countsAt = (at: number, now: number): number =>
  at <= now && at > now - LATE_MS ? at : now;

/** A spend, and the entry of many calls it's added to, begun at `since`. */
interface Added {
  readonly id: string;
  readonly since: number;
  readonly e: Ledger.Entry;
}

/** Add spends to this account's own ledger, with `change` on its row. In the caller's transaction. */
function add(
  context: Account.Context,
  added: readonly Added[],
  chain: readonly number[],
  now: number,
  change: LedgerSql.Change = {},
): void {
  const books = LedgerSql.booksOf(context);
  const wasSpent = books.exhaustedAt !== null;
  for (const { id, since, e } of added)
    LedgerSql.merge(context, books, id, since, e);
  LedgerSql.save(context, books, change);
  spentMore(
    context,
    wasSpent,
    added.map(({ e }) => e),
    chain,
    now,
  );
}

/**
 * What spends set off, in their transaction. The one that uses the budget up queues the telling, so it's
 * said once.
 */
function spentMore(
  context: Account.Context,
  wasSpent: boolean,
  spends: readonly Ledger.Entry[],
  chain: readonly number[],
  now: number,
): void {
  const last = spends.at(-1);
  if (last === undefined) return;
  const books = LedgerSql.booksOf(context);
  if (!wasSpent && books.exhaustedAt !== null)
    BudgetLowOps.noteSpent(context, books, { entry: last, chain });
  else BudgetLowOps.noteLow(context, books, now);
  for (const e of spends) {
    if (e.goal !== null)
      UsageGoalOps.noteGoal(
        context,
        e.goal,
        e.agentId,
        chain,
        isFirst(context, books, spends, e, "goal"),
      );
    if (e.rule !== null)
      UsageCauseOps.noteCause(
        context,
        e.rule,
        e.agentId,
        isFirst(context, books, spends, e, "rule"),
      );
  }
  if (books.oldest !== null && books.oldest < closesBefore(now))
    QueueSql.ensure<Budget.CloseMessage>(
      context.sql,
      { type: "budget/close" },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
  if (wasSpent === (books.exhaustedAt !== null)) BudgetToldOps.spent(context);
  else BudgetToldOps.moved(context);
}

/** Whether these `spends`, in `books` already, are the first its agent spent on `e`'s goal or rule. */
function isFirst(
  context: Account.Context,
  books: Ledger.Books,
  spends: readonly Ledger.Entry[],
  e: Ledger.Entry,
  by: "goal" | "rule",
): boolean {
  const key = e[by];
  if (key === null) return false;
  const now = spends
    .filter((s) => s.agentId === e.agentId && s[by] === key)
    .reduce((sum, s) => sum - s.microUsd, 0);
  const all = Ledger.usedBy(books, e.agentId, (u) => u[by] === key);
  return (
    now > 0 &&
    now === all.reduce((sum, u) => sum + u.microUsd, 0) &&
    LedgerSql.selectCarried(context.sql, books.self, e.agentId, by, key)
      .length === 0
  );
}

/** Whole days (UTC) of spends at least CLOSE_AFTER_MS old end here. */
const closesBefore = (now: number): number =>
  Math.floor(now / Ledger.DAY_MS) * Ledger.DAY_MS - CLOSE_AFTER_MS;

/**
 * The budget/close message: the oldest day no spend can still come into is closed (LedgerSql.closeDay);
 * another is queued while more are. Local SQL only.
 */
function receiveClose(context: Account.Context): void {
  if (LedgerSql.closeDay(context, closesBefore(Date.now())))
    QueueSql.enqueue<Budget.CloseMessage>(
      context.sql,
      { type: "budget/close" },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

/** The entry of this agent's own ledger a spend is added to: one a day, agent, session, goal, rule and model. */
const dayEntry = (e: Ledger.Entry): string =>
  Ledger.CLOSED +
  JSON.stringify([
    Ledger.dayOf(e.at),
    e.agentId,
    e.session,
    e.goal,
    e.rule,
    e.model,
  ]);

/** The running totals a new one is made beside, in case the next call adds to one of them. */
const KEPT_RUNS = 8;
/**
 * The calls and queued spends remembered by id, beside those of the last: the queue may run one again, and the engine
 * may hand a call over again under a new number (agent-egress.ts `counted`), each soon after. A plugin's turns have
 * their writer's mark in place of this (githost#695).
 */
const KEPT_COUNTED = 64;

/** What each running total was when its budget last took it, by the object's storage. */
const taken = new WeakMap<object, Map<string, number>>();

/** The size of a total, which only grows. */
const sizeOf = (u: Budget.Use): number =>
  u.microUsd + u.uncached + u.cached + u.output;

const isTaken = (context: Account.Context, run: Ledger.Run): boolean =>
  taken.get(context.storage)?.get(run.id) === sizeOf(run);

function noteTaken(
  context: Account.Context,
  runs: readonly Ledger.Run[],
): void {
  const sizes = taken.get(context.storage) ?? new Map<string, number>();
  for (const run of runs) sizes.set(run.id, sizeOf(run));
  taken.set(context.storage, sizes);
}

/** Add a spend to the running total it belongs to, or begin one. */
function addToRuns(
  runs: readonly Ledger.Run[],
  budgetId: number,
  letGo: boolean,
  e: Ledger.Entry,
): Ledger.Run[] {
  const use: Budget.Use = { ...e, microUsd: -e.microUsd };
  const model = e.model ?? "";
  const was = runs.find(
    (r) =>
      r.ended !== true &&
      r.budgetId === budgetId &&
      r.letGo === letGo &&
      r.session === e.session &&
      r.goal === e.goal &&
      r.rule === e.rule &&
      r.model === model &&
      Ledger.dayOf(r.at) === Ledger.dayOf(e.at),
  );
  const run: Ledger.Run =
    was === undefined
      ? {
          id: crypto.randomUUID(),
          budgetId,
          letGo,
          at: e.at,
          lastAt: e.at,
          session: e.session,
          goal: e.goal,
          rule: e.rule,
          model,
          ...use4(use),
        }
      : { ...was, ...plus(was, use), lastAt: Math.max(was.lastAt, e.at) };
  return [...runs.filter((r) => r !== was), run];
}

/** The totals worth keeping: those a budget hasn't taken, and the last few added to. */
const keptRuns = (
  context: Account.Context,
  runs: readonly Ledger.Run[],
): Ledger.Run[] =>
  runs.filter((r, i) => i >= runs.length - KEPT_RUNS || !isTaken(context, r));

/** Whether a container's report is counted: they come in order, so whatever is at or before its mark is. */
const isMarked = (marks: LedgerSql.Marks, { stream, seq }: Budget.Mark) =>
  seq <= (marks[stream] ?? 0);

/**
 * Queue what a call cost until the agent's budget is set up, once: `mark` moves with it, in one
 * transaction.
 */
function spendLater(
  context: Account.Context,
  message: Omit<Budget.SpendMessage, "type">,
  mark: Budget.Mark,
): void {
  const self = context.entity.accountId;
  context.storage.transactionSync(() => {
    const { marks } = LedgerSql.selectCounting(context.sql, self);
    if (isMarked(marks, mark)) return;
    LedgerSql.setMarks(context.sql, self, {
      ...marks,
      [mark.stream]: mark.seq,
    });
    queueSpend(context, message);
  });
}

/** Whether the report `mark` names is counted here. */
const isCounted = (context: Account.Context, mark: Budget.Mark): boolean =>
  isMarked(
    LedgerSql.selectCounting(context.sql, context.entity.accountId).marks,
    mark,
  );

/** A container's reports are over, all of them counted: its mark goes. */
function forgetStream(context: Account.Context, stream: string): void {
  const self = context.entity.accountId;
  context.storage.transactionSync(() => {
    const { marks } = LedgerSql.selectCounting(context.sql, self);
    if (marks[stream] === undefined) return;
    LedgerSql.setMarks(
      context.sql,
      self,
      Object.fromEntries(
        Object.entries(marks).filter(([name]) => name !== stream),
      ),
    );
  });
}

/**
 * Count what this agent's calls cost, each once, however often it's told: here, if it's from its own
 * budget, else in the running totals of the budget above. What's counted is safe from then on: a budget
 * that can't be reached gets it later. One transaction, `mark` with it, on a row it writes anyway.
 */
function count(
  context: Account.Context,
  entries: readonly Ledger.Entry[],
  to: number,
  letGo: boolean,
  now: number,
  mark: Budget.Mark | undefined,
  counted: (() => void) | undefined,
): void {
  const self = context.entity.accountId;
  context.storage.transactionSync(() => {
    counted?.();
    const {
      runs,
      counted: ids,
      marks,
      spentOn,
    } = LedgerSql.selectCounting(context.sql, self);
    if (mark !== undefined && isMarked(marks, mark)) return;
    // A plugin's turns are told once by their writer's mark, which `counted` moves.
    const byId = counted === undefined;
    const more = byId
      ? entries.filter((e) => ids?.includes(e.id) !== true)
      : entries;
    const fresh = more.map((e) => ({
      ...e,
      at: countsAt(e.at, now),
    }));
    if (fresh.length === 0) {
      // Counted by its id: the mark moves all the same, so whatever is at or before it is counted.
      if (mark !== undefined)
        LedgerSql.setMarks(context.sql, self, {
          ...marks,
          [mark.stream]: mark.seq,
        });
      return;
    }
    const change = {
      own: -sumOf(fresh),
      spentOn: Ledger.addSpentOn(spentOn, fresh),
      // When it was used, however late it's told: `at` is when it counts.
      usedAt: Math.min(now, Math.max(...more.map((e) => e.at))),
      ...(byId
        ? {
            counted: [
              ...(ids ?? []).slice(-KEPT_COUNTED),
              ...fresh.map((e) => e.id),
            ],
          }
        : {}),
      ...(mark === undefined
        ? {}
        : { marks: { ...marks, [mark.stream]: mark.seq } }),
    };
    if (to === self) {
      add(
        context,
        fresh.map((e) => ({ id: dayEntry(e), since: e.at, e })),
        BudgetOps.treeOf(context).chain,
        now,
        change,
      );
      return;
    }
    LedgerSql.save(context, LedgerSql.booksOf(context), {
      ...change,
      runs: fresh.reduce(
        (all, e) => addToRuns(all, to, letGo, e),
        keptRuns(context, runs),
      ),
    });
    BudgetToldOps.spent(context);
  });
}

/** The running totals of one budget that it hasn't taken: as many as one request carries. */
const untaken = (
  context: Account.Context,
  to: number,
  letGo: boolean,
): Ledger.Run[] =>
  LedgerSql.selectCounting(context.sql, context.entity.accountId)
    .runs.filter(
      (r) => r.budgetId === to && r.letGo === letGo && !isTaken(context, r),
    )
    .slice(0, Ledger.MAX_RUNS);

/**
 * What a budget said it has of these totals is all it will have: they end there, and the rest goes to the
 * budget `next`, or, where that's this agent's own, the one it spends from: its own may have closed
 * meanwhile. As they stand now, since calls went on too. Answers the budget the rest went to.
 */
function passOn(
  context: Account.Context,
  sent: readonly Ledger.Run[],
  had: readonly Budget.Had[],
  next: number,
  now: number,
): number {
  const self = context.entity.accountId;
  return context.storage.transactionSync(() => {
    const to = next === self ? LedgerSql.from(context) : next;
    const { runs } = LedgerSql.selectCounting(context.sql, self);
    let left = runs.filter((r) => !sent.some(({ id }) => id === r.id));
    const here: Added[] = [];
    // One that's gone was passed on by another call's answer.
    for (const run of runs.filter((r) => !left.includes(r))) {
      const use = beyond(run, had.find(({ id }) => id === run.id) ?? NO_USE);
      if (isNothing(use)) continue;
      const e = entryOf(self, run, use);
      if (to === self) here.push({ id: dayEntry(e), since: e.at, e });
      else left = addToRuns(left, to, run.letGo, e);
    }
    if (here.length > 0)
      add(context, here, BudgetOps.treeOf(context).chain, now, { runs: left });
    else LedgerSql.save(context, LedgerSql.booksOf(context), { runs: left });
    return to;
  });
}

/**
 * Send a budget above the running totals it hasn't taken (1 call): how it stands, or, once the rest is
 * passed on to it, who takes them instead. undefined: there was nothing to send. Throws when it can't be
 * reached: what it hasn't taken stays in the totals.
 */
async function sendRuns(
  context: Account.Context,
  access: Client.AccountAccess,
  to: number,
  letGo: boolean,
): Promise<Budget.Standing | number | undefined> {
  const self = context.entity.accountId;
  const runs = untaken(context, to, letGo);
  if (runs.length === 0) return undefined;
  const { chain } = BudgetOps.treeOf(context);
  const answer = await BudgetClient.spendBelow(
    access,
    { accountId: to },
    { agentId: self, chain, letGo, runs },
  );
  if (!("ask" in answer)) {
    noteTaken(context, runs);
    return answer;
  }
  const { ask: next, open, had } = answer;
  // It spends from whoever took over from the one it knew, or its own share, which lands if it hadn't.
  if (!letGo && LedgerSql.from(context) === to) {
    if (next !== self) LedgerSql.setFrom(context.sql, self, next, Date.now());
    else context.storage.transactionSync(() => landShare(context, open));
  }
  return passOn(context, runs, had, next, Date.now());
}

/**
 * Send every budget above what it hasn't taken (at most Budget.MAX_PASSES calls): with budget/told, so a total
 * that didn't get there is never more than that behind. Throws when one is left.
 */
async function settleAll(context: Account.Context, rid: string): Promise<void> {
  const self = context.entity.accountId;
  const { sql } = context;
  const due = (): Ledger.Run | undefined =>
    LedgerSql.selectCounting(sql, self).runs.find((r) => !isTaken(context, r));
  if (due() === undefined) return;
  const access = await BudgetOps.budgetAccess(context, self, rid);
  for (let calls = 0; calls < Budget.MAX_PASSES; calls++) {
    const run = due();
    if (run === undefined) break;
    await sendRuns(context, access, run.budgetId, run.letGo);
  }
  // Of the totals taken, only the last budget's stay: after a wake each is sent again, and those of
  // many budgets would never all be.
  context.storage.transactionSync(() => {
    const { runs } = LedgerSql.selectCounting(sql, self);
    const last = runs.at(-1);
    const left = runs.filter(
      (r) =>
        !isTaken(context, r) ||
        (r.ended !== true &&
          r.budgetId === last?.budgetId &&
          r.letGo === last.letGo),
    );
    if (left.length < runs.length)
      LedgerSql.save(context, LedgerSql.booksOf(context), { runs: left });
  });
  if (due() !== undefined) throw unreachable();
}

/**
 * POST /pitr/ended, after this object went back to a moment before: nothing more is added to its running
 * totals, since one that went back and grew again would hide what was spent between. They're still sent,
 * for what their budgets never had, and the next spend begins new ones. Again, it changes nothing.
 */
function endRuns(context: Account.Context): void {
  context.storage.transactionSync(() => {
    const { runs } = LedgerSql.selectCounting(
      context.sql,
      context.entity.accountId,
    );
    if (runs.every((r) => r.ended === true)) return;
    LedgerSql.save(context, LedgerSql.booksOf(context), {
      runs: runs.map((r) => ({ ...r, ended: true as const })),
    });
    BudgetToldOps.soon(context);
  });
}

/** The budget that takes a call `budgetId` let go, or, with none named, the one it spends from now. */
function takerOf(
  context: Account.Context,
  budgetId: number | null,
): { readonly to: number; readonly letGo: boolean } {
  const self = context.entity.accountId;
  const from = LedgerSql.from(context);
  // Its own, gone on since (it retired): the one it went to takes it.
  const letGo =
    budgetId !== null &&
    (budgetId !== self || from === self) &&
    LedgerSql.selectAllFrom(context.sql, self).includes(budgetId);
  return { to: letGo ? budgetId : from, letGo };
}

/**
 * Write what this agent's calls cost, to the budget that let them go (`budgetId`, as POST /budget/ask
 * named it), or, with none named, the one it spends from now (1 call, and 1 for each passed on to).
 * Throws when that can't be reached, once it's counted here: told again, it isn't counted again.
 * `counted` runs in the transaction that counts them, for what the caller keeps of that.
 */
async function spend(
  context: Account.Context,
  rid: string,
  entries: readonly Ledger.Entry[],
  budgetId: number | null,
  mark?: Budget.Mark,
  counted?: () => void,
): Promise<Budget.Standing> {
  const self = context.entity.accountId;
  const { to, letGo } = takerOf(context, budgetId);
  count(context, entries, to, letGo, Date.now(), mark, counted);
  if (to === self) return standingHere(context, self);
  try {
    const access = await BudgetOps.budgetAccess(context, self, rid);
    let at = to;
    for (let passes = 0; passes < Budget.MAX_PASSES; passes++) {
      const sent = await sendRuns(context, access, at, letGo);
      if (sent === undefined)
        return await standing(context, rid, Budget.MAX_PASSES - passes);
      if (typeof sent !== "number") return sent;
      if (sent === self) return standingHere(context, self);
      at = sent;
    }
    throw unreachable();
  } catch (error) {
    context.storage.transactionSync(() => BudgetToldOps.soon(context));
    throw error;
  }
}

const RETRY_MS = 5_000;
const MAX_RETRY_MS = 600_000;
/** Tries of a cost over about two days, past which its budget may have closed the day it was in. */
const SPEND_TRIES = 290;

/** What an agent spent before its budget was set up waits in its queue until it is. */
function queueSpend(
  context: Account.Context,
  message: Omit<Budget.SpendMessage, "type">,
): void {
  const { tries = 0 } = message;
  QueueSql.enqueue<Budget.SpendMessage>(
    context.sql,
    { type: "budget/spend", ...message },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled:
        Date.now() + Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** Math.min(tries, 8)),
    },
  );
}

/**
 * The budget/spend message: never throws; what fails is queued again. What it cost is counted here,
 * and sent with budget/told.
 */
function receiveSpend(
  context: Account.Context,
  message: Budget.SpendMessage,
): void {
  const { entries, budgetId } = message;
  try {
    const { to, letGo } = takerOf(context, budgetId);
    count(context, entries, to, letGo, Date.now(), undefined, undefined);
    context.storage.transactionSync(() => BudgetToldOps.soon(context));
  } catch (error) {
    console.error(
      failureLine(`budget/spend: ${String(context.entity.accountId)}`, error),
    );
    const tries = (message.tries ?? 0) + 1;
    if (tries < SPEND_TRIES) queueSpend(context, { ...message, tries });
  }
}

/**
 * POST /budget/ask, auth's own for the agent's owner (POST /claude/spend): may a call to Claude go? A
 * stop or a retirement refuses it from the moment it's made, whatever is left: githostd ends the
 * session and keeps its work itself, with no call to Claude. Then the one question, of the budget it
 * spends from.
 */
async function ask(
  access: Account.ContextAccess,
  asks: Budget.AskBody,
): Promise<Budget.Asked> {
  const ended = SessionOps.endedOf(access);
  if (ended.retiredAt !== null || ended.revokedAt !== null)
    return { kind: "ended", by: "retire" };
  if (ended.stoppedAt !== null) return { kind: "ended", by: "stop" };
  const beyond = beyondLimit(access.context, asks);
  if (beyond !== undefined) return { kind: "beyond", message: beyond };
  const { budgetId, spentAt } = await standing(
    access.context,
    access.rid,
  ).catch((error: unknown) => {
    noteAsked(access.context, false, Date.now());
    throw error;
  });
  noteAsked(access.context, true, Date.now());
  return spentAt === null ? { kind: "go", budgetId } : { kind: "spent" };
}

/** Refused this long because its budget couldn't be read, it's logged: longer than a budget's change takes to be heard. */
const UNREAD_MS = 60_000;
/** And again this often while it lasts. */
const UNREAD_AGAIN_MS = 10 * 60_000;

/** Since when each agent's calls have been refused for that, and when it was last logged, while it's awake. */
const unread = new WeakMap<
  object,
  { readonly since: number; readonly said: number | null }
>();

/**
 * Whether its budget could be read for a call. An agent whose every call is refused looks stopped for no reason, so one
 * that goes on being refused is logged, for whoever runs githost to find before its person has to say (githost#1140).
 */
function noteAsked(
  context: Account.Context,
  answered: boolean,
  now: number,
): void {
  if (answered) {
    unread.delete(context.storage);
    return;
  }
  const { since, said } = unread.get(context.storage) ?? {
    since: now,
    said: null,
  };
  const says =
    now - since >= UNREAD_MS &&
    (said === null || now - said >= UNREAD_AGAIN_MS);
  unread.set(context.storage, { since, said: says ? now : said });
  if (says)
    console.error(
      JSON.stringify({
        event: "budget-unread",
        agent: context.entity.accountId,
        refusedFor: now - since,
      }),
    );
}

/**
 * What a call asks for past the limit its live session's starter set (that starter's own models and
 * effort as the session began), in words; undefined when it's within, or nothing limits it. Asked on
 * every call, so the agent's own code can't call past it, whatever it sends. An effort githost doesn't
 * know is past any limit; a call that names none is Claude's default, and passes. A grant changed
 * since holds from its next session; a stop applies it at once.
 */
function beyondLimit(
  context: Account.Context,
  asks: Budget.AskBody,
): string | undefined {
  if (asks.model === null && asks.effort === null) return undefined;
  const limit = SessionSql.selectLiveLimit(
    context.sql,
    context.entity.accountId,
  );
  if (limit === undefined) return undefined;
  const beyond = choiceBeyond(limit, {
    model: asks.model,
    effort: asks.effort,
  });
  return beyond.length === 0
    ? undefined
    : "This session may not call Claude on this, so the call wasn't made: " +
        beyond.join("; ");
}

/** The goals carried that a question by goal reads, by what they cost; the rest is summed (Budget.USED_REST). */
const GOALS_PAGE = 100;
/** The days and models carried that a question by day reads, newest first. */
const DAYS_PAGE = 400;

/**
 * What `agentId` used from this budget, summed by `by` and model, newest first: the open days held, and
 * the days closed read by key (LedgerCarried).
 */
function usedHere(
  context: Account.Context,
  agentId: number,
  q: UsedQuery,
): Budget.Used[] {
  const books = LedgerSql.booksOf(context);
  const sums = new Map<string, Budget.Used>();
  const put = (
    key: string,
    u: Budget.Use & {
      readonly model: string;
      readonly firstAt: number;
      readonly lastAt: number;
    },
  ): void => {
    const id = JSON.stringify([key, u.model]);
    const was = sums.get(id);
    sums.set(id, {
      key,
      model: u.model,
      ...plus(was ?? NO_USE, use4(u)),
      firstAt: Math.min(was?.firstAt ?? u.firstAt, u.firstAt),
      lastAt: Math.max(was?.lastAt ?? u.lastAt, u.lastAt),
    });
  };
  for (const u of Ledger.usedBy(books, agentId, keepOf(q)))
    put(q.by === "total" ? "" : (u[q.by] ?? ""), u);
  for (const c of carriedFor(context, books.self, agentId, q))
    put(q.by === "total" ? "" : c.key, c);
  return [...sums.values()].sort((a, b) => b.lastAt - a.lastAt);
}

/** What a question about use reads of the days closed: a page of rows, by key. */
function carriedFor(
  context: Account.Context,
  budgetId: number,
  agentId: number,
  q: UsedQuery,
): LedgerSql.Carried[] {
  const { sql } = context;
  // Sessions are carried by session alone: asked by session, or for a total of some.
  if (q.sessions !== undefined)
    return LedgerSql.selectCarriedKeys(
      sql,
      budgetId,
      agentId,
      "session",
      q.sessions,
    );
  if (q.by === "day" || (q.by === "total" && q.since !== undefined))
    return LedgerSql.selectCarriedDays(
      sql,
      budgetId,
      agentId,
      q.since ?? "",
      DAYS_PAGE,
    );
  if (q.by === "total")
    return LedgerSql.selectCarried(sql, budgetId, agentId, "model");
  // Goals carry no days: asked since one, only the open days answer.
  if (q.by !== "goal" || q.since !== undefined) return [];
  const most = LedgerSql.selectCarriedMost(
    sql,
    budgetId,
    agentId,
    "goal",
    GOALS_PAGE,
  );
  if (most.length < GOALS_PAGE) return most;
  const all = LedgerSql.selectCarried(sql, budgetId, agentId, "model");
  const sum = (of: readonly LedgerSql.Carried[]): Budget.Use =>
    of.reduce<Budget.Use>((s, c) => plus(s, use4(c)), NO_USE);
  const [shown, total] = [sum(most), sum(all)];
  return [
    ...most,
    {
      key: Budget.USED_REST,
      model: "",
      microUsd: total.microUsd - shown.microUsd,
      uncached: total.uncached - shown.uncached,
      cached: total.cached - shown.cached,
      output: total.output - shown.output,
      firstAt: Math.min(...all.map((c) => c.firstAt)),
      lastAt: Math.max(...all.map((c) => c.lastAt)),
    },
  ];
}

/** What a question about use is narrowed to. */
interface UsedQuery {
  readonly by: Budget.UsedBy;
  /** Sessions, by id; absent: all. */
  readonly sessions?: readonly string[] | undefined;
  /** The first day (UTC); absent: ever. */
  readonly since?: string | undefined;
}

const keepOf =
  (q: UsedQuery) =>
  (u: Ledger.Used): boolean =>
    (q.sessions === undefined ||
      (u.session !== null && q.sessions.includes(u.session))) &&
    (q.since === undefined || u.day >= q.since);

/** Sessions one question may name: a page of them. */
const MAX_USED_SESSIONS = 100;

function parseUsed(params: URLSearchParams): UsedQuery & {
  readonly agentId: number;
} {
  const agentId = Number(params.get("agentId"));
  const by = (["total", "session", "goal", "day"] as const).find(
    (b) => b === params.get("by"),
  );
  if (!Number.isSafeInteger(agentId) || agentId <= 0 || by === undefined)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "agentId: an agent's id; by: total, session, goal or day",
    });
  const sessions = params.get("sessions");
  const since = params.get("since");
  // What's carried has no day for a goal or a session, so these would leave the days closed out.
  if (
    (by === "session" && sessions === null) ||
    (sessions !== null && (since !== null || by === "day" || by === "goal")) ||
    (by === "goal" && since !== null)
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message:
        "by=session names its sessions; sessions are asked by total or session, with no since; by=goal takes no since",
    });
  return {
    agentId,
    by,
    ...(sessions === null
      ? {}
      : { sessions: sessions.split(",").slice(0, MAX_USED_SESSIONS) }),
    ...(since === null ? {} : { since }),
  };
}

/** GET /budget/used: what an agent used from this budget, for that agent's own pages. */
function getUsed(
  access: Account.ContextAccess,
  params: URLSearchParams,
): readonly Budget.Used[] {
  const q = parseUsed(params);
  BudgetOps.requireBudgetOf(access, q.agentId);
  return usedHere(access.context, q.agentId, q);
}

/** Budgets an agent's pages ask for what it used: the ones it spent from last. */
const MAX_USED_BUDGETS = 6;

/** What this agent has used, from each budget it has spent from (1 call for each but its own). */
async function usedOf(
  context: Account.Context,
  rid: string,
  q: UsedQuery,
): Promise<Budget.Used[]> {
  const self = context.entity.accountId;
  const budgets = LedgerSql.selectAllFrom(context.sql, self).slice(
    0,
    MAX_USED_BUDGETS,
  );
  const access = budgets.some((id) => id !== self)
    ? await BudgetOps.budgetAccess(context, self, rid)
    : undefined;
  const used = await Promise.all(
    budgets.map(async (id) =>
      id === self || access === undefined
        ? usedHere(context, self, q)
        : await BudgetClient.getUsed(
            access,
            { accountId: id },
            {
              agentId: self,
              by: q.by,
              since: q.since ?? null,
              sessions: q.sessions?.join(",") ?? null,
            },
          ),
    ),
  );
  const sums = new Map<string, Budget.Used>();
  for (const u of used.flat()) {
    const id = JSON.stringify([u.key, u.model]);
    const was = sums.get(id);
    sums.set(
      id,
      was === undefined
        ? u
        : {
            ...u,
            ...plus(was, u),
            firstAt: Math.min(was.firstAt, u.firstAt),
            lastAt: Math.max(was.lastAt, u.lastAt),
          },
    );
  }
  return [...sums.values()].sort((a, b) => b.lastAt - a.lastAt);
}

/** Agents told of a raise at once: one call each. */
const RAISED_PAGE = 8;

/**
 * The budget/raised message, at a budget that was spent and has something left again: tell a page of
 * the agents that spent from it (POST /budget/above at each, 1 call each), then queue the next page.
 * Never throws. Those that don't answer are asked again by themselves, up to an hour apart, until they do: an
 * agent that isn't told stays asleep. Each is told with the raise's one time, so one that heard it on an
 * earlier try isn't woken by it again.
 */
async function tellRaised(
  context: Account.Context,
  message: Budget.RaisedMessage,
): Promise<void> {
  const { sql } = context;
  const books = LedgerSql.booksOf(context);
  // Spent again since, or retired: they'd hear nothing they can use.
  if (Ledger.spentAt(books) !== null) return;
  const page = message.only ?? raisedPage(context, books, message.after);
  const at = message.at ?? Date.now();
  let silent: readonly number[] = [];
  let asked = false;
  try {
    // Its own was taken away: what they spend from is what it spends from (1 call or more).
    const now = await standing(context, crypto.randomUUID());
    if (now.spentAt !== null) return;
    const access = await BudgetOps.budgetAccess(
      context,
      books.self,
      crypto.randomUUID(),
    );
    const told = await Promise.allSettled(
      page.map((id) =>
        BudgetClient.raisedAbove(
          access,
          { accountId: id },
          { budgetId: books.self, left: Budget.headroomOf(now.state), at },
        ),
      ),
    );
    asked = true;
    silent = page.filter((_, i) => {
      const t = told[i];
      return t?.status === "rejected" && !BudgetOps.isRefused(t.reason);
    });
  } catch (error) {
    console.error(failureLine(`budget/raised: ${String(books.self)}`, error));
  }
  const last = page.at(-1);
  if (
    asked &&
    message.only === undefined &&
    page.length === RAISED_PAGE &&
    last !== undefined
  )
    QueueSql.enqueue<Budget.RaisedMessage>(
      sql,
      { type: "budget/raised", after: last, at },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
  if (asked && silent.length === 0) return;
  const tries = (message.tries ?? 0) + 1;
  QueueSql.enqueue<Budget.RaisedMessage>(
    sql,
    {
      type: "budget/raised",
      after: message.after,
      tries,
      at,
      only: asked ? silent : message.only,
    },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: Date.now() + BudgetOps.newsRetryMs(tries),
      failing: true,
    },
  );
}

/**
 * A page of the other agents that have spent from a budget, in id order, past `after`: of the open days
 * held, and of those carried, a row read each.
 */
const raisedPage = (
  context: Account.Context,
  books: Ledger.Books,
  after: number,
): number[] =>
  [
    ...new Set([
      ...[...books.used.values()].map((u) => u.agentId),
      ...LedgerSql.selectCarriedAgents(
        context.sql,
        books.self,
        after,
        RAISED_PAGE + 1,
      ),
    ]),
  ]
    .filter((id) => id !== books.self && id > after)
    .sort((a, b) => a - b)
    .slice(0, RAISED_PAGE);

/** In the caller's transaction: this budget was spent, and something is left of it again. */
function noteRaised(context: Account.Context): void {
  if (raisedPage(context, LedgerSql.booksOf(context), 0).length === 0) return;
  QueueSql.ensure<Budget.RaisedMessage>(
    context.sql,
    { type: "budget/raised", after: 0 },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * POST /budget/above, at an agent: a budget it spent from was spent, and has something left. When it's
 * the one it spends from now, it's told on its own Inbox (1), which wakes it.
 */
async function raised(
  access: Account.ContextAccess,
  body: Budget.AboveBody,
): Promise<void> {
  BudgetOps.requireBudgetOf(access, body.budgetId);
  const { context } = access;
  const { sql, entity } = context;
  if (
    entity.type !== "Bot" ||
    entity.retiredAt !== null ||
    LedgerSql.selectFrom(sql, entity.accountId) !== body.budgetId
  )
    return;
  // Its home no longer counts it stopped by that budget.
  context.storage.transactionSync(() => {
    SessionSql.setHeld(sql, entity.accountId, null);
    SessionOps.restop(context);
  });
  const { told, refused } = await BudgetOps.tellOnce(access, {
    to: entity.accountId,
    news: "funded",
    by: body.budgetId,
    title:
      "Budget: the budget you spend from was raised" +
      (body.left === null
        ? ""
        : ", " +
          Budget.usdDown(body.left) +
          " to spend between you and the rest of your team"),
    at: body.at,
  });
  // Hearing it is what wakes it, so the budget's queue has to know to ask again (tellRaised, githost#858).
  if (!told && !refused)
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message: "It couldn't be told its budget was raised; try again shortly",
    });
}

export type { UsedQuery };
export {
  endRuns,
  settleAll,
  MAX_USED_BUDGETS,
  again,
  ask,
  askBelow,
  askBudget,
  follow,
  getUsed,
  nearer,
  noteAsked,
  noteRaised,
  passesOn,
  spendLater,
  forgetStream,
  isCounted,
  raised,
  receiveClose,
  receiveSpend,
  spend,
  spendBelow,
  standing,
  payerOf,
  standingHere,
  unreachable,
  closesBefore,
  tellRaised,
  usedHere,
  usedOf,
  parseUsed,
};
