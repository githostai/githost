// The usage aspect's ops (docs/contributing/agents.md, "Budgets and spend"): what
// an agent's sessions used, priced (usage.ts) and spent from the budget it spends from
// (budget-spend-ops.ts), and that added up again for its pages. Nothing of it is kept here: a budget's
// ledger is the one record of what was spent.
//
// An agent in githost's own container is counted at the engine's door, from Claude's own answers (POST
// /usage/claude): the agent's code can rewrite its plugin, and can't rewrite Claude's answer. For those
// sessions (`metered`) the plugin's reports say only what the session is doing. Anywhere else the
// plugin reports each turn's tokens, and its reports are the spend.
//
// Each counts once, however often it's told: a call by the engine's id for it, a turn by the plugin's.
import { failureLine } from "@githost/lib/failure-line";
import { countItems } from "@githost/lib/row-meter-part";
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as BudgetOps from "../budget/budget-ops.ts";
import * as BudgetSpendOps from "../budget/budget-spend-ops.ts";
import * as Budget from "../budget/budget.ts";
import * as Ledger from "../budget/ledger.ts";
import * as LedgerSql from "../budget/ledger-sql.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import * as AskerOps from "../goal/asker-ops.ts";
import * as Session from "../session/session.ts";
import * as SessionOps from "../session/session-ops.ts";
import { readingOf } from "../session/reading.ts";
import * as SessionSql from "../session/session-sql.ts";
import * as TimerOps from "../timer/timer-ops.ts";
import * as Started from "../session/started.ts";
import * as TasksSql from "../transcript/transcript-tasks-sql.ts";
import * as UsageCauseOps from "./usage-cause-ops.ts";
import { type Spend, spendOfCall, spendsOf } from "./usage.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** The longest id a report names: a session or a turn. */
const MAX_NAME = 200;
/** The longest model id a report names (main's). */
const MAX_MODEL = 100;

const isName = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_NAME;

/**
 * The most of any one count a turn reports: far past any real turn (a million-token context,
 * many times over), and low enough that pricing every field at the dearest model stays well inside
 * a safe integer of micro-dollars, however many turns add up.
 */
const MAX_COUNT = 1e10;
const isCount = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= MAX_COUNT;

function parseCounts(
  value: Readonly<Record<string, unknown>>,
): Session.TokenCounts {
  const { input, output, cacheCreation, cacheRead } = value;
  const cacheCreation1h = value.cacheCreation1h ?? 0;
  if (
    !isCount(input) ||
    !isCount(output) ||
    !isCount(cacheCreation) ||
    !isCount(cacheRead) ||
    !isCount(cacheCreation1h)
  )
    throw invalid("usage: whole numbers, 0 or more");
  if (cacheCreation1h > cacheCreation)
    throw invalid("usage: an hour's cache writes are part of all of them");
  return { input, output, cacheCreation, cacheRead, cacheCreation1h };
}

function parseModelTokens(value: unknown): Session.TurnTokens {
  if (!AccountOps.isRecord(value)) throw invalid("usage: objects");
  const { model } = value;
  if (
    typeof model !== "string" ||
    model.length === 0 ||
    model.length > MAX_MODEL
  )
    throw invalid(
      "usage.model: a model id, at most " + MAX_MODEL + " characters",
    );
  return { model, ...parseCounts(value) };
}

/** One model's in a turn, with the part its calls with a long prompt used. */
function parseTurnUse(value: unknown): Session.TurnUse {
  const all = parseModelTokens(value);
  const said: unknown = Reflect.get(Object(value), "long");
  if (said === undefined) return all;
  if (!AccountOps.isRecord(said)) throw invalid("usage.long: an object");
  const long = parseCounts(said);
  if (
    long.input > all.input ||
    long.output > all.output ||
    long.cacheRead > all.cacheRead ||
    long.cacheCreation1h > all.cacheCreation1h ||
    long.cacheCreation - long.cacheCreation1h >
      all.cacheCreation - all.cacheCreation1h
  )
    throw invalid("usage.long: a part of the rest");
  return { ...all, long };
}

/** The most searches one call is charged for: far past any real one. */
const MAX_SEARCHES = 1000;

/**
 * One call's, by default neither fast nor in the US, with no search. The engine keeps an agent's newest
 * report as it was written and sends it again when the agent next wakes, however long after
 * (spend-outbox.ts), so one may say less than today's do. Refused, it would be logged as money lost.
 */
function parseCallTokens(value: unknown): Session.CallTokens {
  const tokens = parseModelTokens(value);
  const part = (name: string): unknown => Reflect.get(Object(value), name);
  const flag = (name: string): boolean => {
    const v = part(name) ?? false;
    if (typeof v !== "boolean") throw invalid("usage." + name + ": a boolean");
    return v;
  };
  const searches = part("searches") ?? 0;
  if (!isCount(searches))
    throw invalid("usage.searches: how many web searches");
  return {
    ...tokens,
    fast: flag("fast"),
    us: flag("us"),
    searches: Math.min(searches, MAX_SEARCHES),
  };
}

function parseTurn(value: unknown): Session.Turn {
  if (!AccountOps.isRecord(value)) throw invalid("turns: objects");
  const { turn, state, at, usage, waits, wakeAt } = value;
  const started =
    value["started"] === undefined
      ? undefined
      : Started.parse(value["started"]);
  if (typeof turn !== "string") throw invalid(TURN_IS);
  writerTurn(turn);
  if (state !== "working" && state !== "idle")
    throw invalid("state: working or idle");
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0)
    throw invalid("at: a time");
  if (!Array.isArray(usage)) throw invalid("usage: a list");
  if (waits !== undefined && waits !== "started")
    throw invalid("waits: started, or absent");
  if (value["started"] !== undefined && started === undefined)
    throw invalid(Started.IS);
  if (
    wakeAt !== undefined &&
    (typeof wakeAt !== "number" || !Number.isSafeInteger(wakeAt) || wakeAt < 0)
  )
    throw invalid("wakeAt: a time");
  return {
    turn,
    state,
    at,
    usage: usage.map(parseTurnUse),
    ...(waits === undefined ? {} : { waits }),
    ...(started === undefined ? {} : { started }),
    ...(wakeAt === undefined ? {} : { wakeAt }),
  };
}

/** POST /session/usage's body: within MAX_TURNS turns and MAX_MODELS models. */
function parseUsageBody(body: unknown): Session.UsageBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { session, turns } = body;
  if (!isName(session)) throw invalid("session: a session id");
  if (!Array.isArray(turns) || turns.length === 0)
    throw invalid("turns: a list of at least one");
  if (turns.length > Session.MAX_TURNS)
    throw invalid("turns: at most " + String(Session.MAX_TURNS));
  const parsed = turns.map(parseTurn);
  const models = new Set(parsed.flatMap((t) => t.usage.map((m) => m.model)));
  if (models.size > Session.MAX_MODELS)
    throw invalid("usage: at most " + String(Session.MAX_MODELS) + " models");
  return { session, turns: parsed };
}

/**
 * The agent's session a report names, as its record has it: undefined when it hasn't one by that id
 * (never, or pruned since), which is no-session.
 */
function reportedSession(
  context: Account.Context,
  session: string,
): Session.Val | undefined {
  if (context.entity.type !== "Bot") return undefined;
  return SessionSql.select(context.sql, {
    accountId: context.entity.accountId,
    id: session,
  });
}

/**
 * How long after its session ended a turn may still be told: past it, 410 too-late, and the plugin lets
 * it go (its `UNSENT_DAYS` are as many). That a turn counts once doesn't rest on it: its writer's mark
 * stays as long as its session does.
 */
const LATE_TURNS_MS = 7 * Ledger.DAY_MS;

/**
 * Only the agent itself reports, on a full credential (a fine-grained token spends nothing). A
 * session token reports for its own session, or late for one of its agent's that has ended: what an
 * earlier session used and couldn't report before it ended (the plugin keeps it on disk), up to
 * LATE_TURNS_MS after. Each turn still counts once, under the session it was used in.
 */
function requireReporter(
  access: Account.ContextAccess,
  body: Session.UsageBody,
  now: number,
): Session.Val {
  const { context } = access;
  if (context.entity.type !== "Bot")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not an agent",
    });
  const principal = AccountOps.principalOf(access);
  if (principal === undefined || !AccountOps.isSelf(access))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only the agent itself reports its usage",
    });
  AccountOps.requireFullCredential(access);
  const row = reportedSession(context, body.session);
  if (row === undefined)
    throw new HttpError({
      status: 404,
      type: "no-session",
      message: "No such session",
    });
  if (
    principal.session !== null &&
    principal.session !== body.session &&
    row.state !== "ended"
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "A session's token reports for that session, or late for one that has ended",
    });
  if (row.endedAt !== null && row.endedAt < now - LATE_TURNS_MS)
    throw new HttpError({
      status: 410,
      type: "too-late",
      message:
        "The session ended more than 7 days ago: what it used can't be counted now",
    });
  return row;
}

/** A plugin's turn id, `<writer>.<n>` (#541): its process, and the turn's number there, from 1. */
const WRITER_TURN = /^([A-Za-z0-9_-]{12})\.([1-9][0-9]{0,14})$/;

/** Said of any other id: what sends one is a plugin from before those (githost#695). */
const TURN_IS =
  "turn: <writer>.<n>, as githost's plugin names it. If the plugin sent this, it's too old for githost to count its turns: update it";

/** Who wrote a turn, and its number. Throws for an id that says neither: it couldn't be counted just once. */
function writerTurn(turn: string): {
  readonly writer: string;
  readonly n: number;
} {
  const m = WRITER_TURN.exec(turn);
  if (m?.[1] === undefined) throw invalid(TURN_IS);
  return { writer: m[1], n: Number(m[2]) };
}

/** What a turn or a call used, as entries of the ledger it's spent from: one for each model. */
function entriesOf(
  context: Account.Context,
  session: Session.Val,
  id: string,
  at: number,
  spends: readonly Spend[],
): Ledger.Entry[] {
  const goal = Session.goalKey(session.goal);
  return spends.map((s) => ({
    id: id + ":" + s.model,
    kind: "spend",
    at,
    microUsd: -s.microUsd,
    agentId: context.entity.accountId,
    otherId: null,
    byId: null,
    session: session.id,
    goal: goal === "" ? null : goal,
    rule: UsageCauseOps.ruleOf(session.cause),
    model: s.model,
    uncached: s.uncached,
    cached: s.cached,
    output: s.output,
  }));
}

/**
 * The newest time each account's session was heard doing something, by its own clock: what's stored can
 * be a minute behind (SessionSql.setActivity), and a late report must not pass for newer. Gone when the
 * object restarts; SessionSql.setActivity uses it only within that minute of what's stored.
 */
const heard = new WeakMap<
  object,
  { readonly id: string; readonly at: number }
>();

/**
 * What a session is doing, from a turn or a call at `at`, in one transaction. One Claude answered,
 * after the session failed, says it's back at work (session-ops.ts turnRan).
 */
function noteTurn(
  context: Account.Context,
  ref: Session.Ref,
  turn: Pick<Session.Turn, "state" | "at" | "waits" | "started" | "wakeAt"> & {
    readonly answered: boolean;
    readonly call: boolean;
  },
  now: number,
): void {
  context.storage.transactionSync(() => {
    const last = heard.get(context.storage);
    const newest = last?.id === ref.id ? last.at : null;
    // Written, it's what's stored; else remembered while it's the newest heard. A call isn't: one after a
    // turn's end can be told before it, and must not make it late.
    const written = SessionSql.setActivity(context.sql, ref, turn, now, newest);
    if (
      written !== "not" ||
      (!turn.call && (newest === null || turn.at > newest))
    ) {
      heard.set(context.storage, { id: ref.id, at: turn.at });
      // The turn ended with no subagent left running: a kind is said only where all that runs is of it.
      const { waits, started } = turn;
      const kind = started?.kind ?? "helper";
      if (
        turn.state === "idle" &&
        ((waits ?? null) === null || kind !== "helper")
      )
        countItems(
          TasksSql.dropAll(context.sql, {
            accountId: ref.accountId,
            session: ref.id,
          }),
        );
    }
    // A turn's end or start: its home hears, as SessionOps.activityMoved says when.
    if (written === "moved")
      SessionOps.activityMoved(context, ref, turn.state, now);
    else if (written === "again" && turn.state === "idle")
      SessionOps.restsMoved(context, ref);
    if (written !== "not" && turn.state === "idle")
      AskerOps.mayBeOver(context, now);
    if (turn.answered) {
      SessionOps.turnRan(context, ref, turn.at);
      TimerOps.answered(context);
    }
  });
}

const recordedOf = (
  standing: Budget.Standing,
  session: Session.Val,
): Session.UsageRecorded => ({
  budget: standing.state,
  lowered: standing.lowered,
  ended: session.state === "ended",
});

/**
 * POST /session/usage: what the plugin reports of its session. Its turns are spent from the budget the
 * agent spends from (1 call, when that's another's, and 1 for each it's passed on to), and the answer
 * says how that stands: exhaustedAt set while nothing is left, so the plugin tells the session to stop
 * and wait. 503 when it can't be reached: the plugin keeps the report and sends it again.
 */
/**
 * Each object's (session, writer) with a report being counted: between reading a writer's mark and
 * raising it, spend may wait on the budget above, and a second report of the same turns then would
 * read the same mark. In memory: an object evicted ends its requests with it.
 */
const reporting = new WeakMap<Account.Context["storage"], Set<string>>();

async function reportUsage(
  access: Account.ContextAccess,
  body: Session.UsageBody,
  now: number,
): Promise<Session.UsageRecorded> {
  const session = requireReporter(access, body, now);
  const { context } = access;
  const writers = [
    ...new Set(body.turns.map((t) => writerTurn(t.turn).writer)),
  ].map((w) => session.id + "\n" + w);
  const held = reporting.get(context.storage) ?? new Set<string>();
  reporting.set(context.storage, held);
  if (writers.some((w) => held.has(w)))
    throw new HttpError({
      status: 503,
      type: "reporting",
      message:
        "A report of this process's turns is being counted; send this one again once it's answered",
    });
  for (const w of writers) held.add(w);
  try {
    return await reportHeld(access, session, body, now);
  } finally {
    for (const w of writers) held.delete(w);
  }
}

/** reportUsage, with no other report of its writers in flight. */
async function reportHeld(
  access: Account.ContextAccess,
  session: Session.Val,
  body: Session.UsageBody,
  now: number,
): Promise<Session.UsageRecorded> {
  const { context, rid } = access;
  // Each turn once, however late it's told again: a writer's turns come in order, so those at or below
  // its mark are counted already, and the mark moves in the same transaction that counts the rest.
  const raised = new Map<string, number>();
  for (const { writer, n } of body.turns.map((t) => writerTurn(t.turn)))
    raised.set(writer, Math.max(n, raised.get(writer) ?? 0));
  const marks = SessionSql.selectTurnMarks(context.sql, session, [
    ...raised.keys(),
  ]);
  const fresh = body.turns.filter((t) => {
    const { writer, n } = writerTurn(t.turn);
    return n > (marks.get(writer) ?? 0);
  });
  const counted = (): void => {
    SessionSql.raiseTurnMarks(context.sql, session, raised);
  };
  const entries = session.metered
    ? []
    : fresh.flatMap((t) =>
        entriesOf(
          context,
          session,
          "turn:" + session.id + ":" + t.turn,
          t.at,
          spendsOf(t.usage),
        ),
      );
  if (entries.length === 0 && !session.metered)
    context.storage.transactionSync(counted);
  const standing =
    entries.length === 0
      ? await BudgetSpendOps.standing(context, rid)
      : await BudgetSpendOps.spend(
          context,
          rid,
          entries,
          null,
          undefined,
          counted,
        );
  const used = (t: Session.Turn): boolean =>
    spendsOf(t.usage).some((s) => s.microUsd > 0);
  // Its first report since it came up: a mark that it couldn't be reached goes.
  if (body.turns.length > 0)
    context.storage.transactionSync(() =>
      SessionOps.pluginHeard(context, session, now),
    );
  for (const t of body.turns.toSorted((a, b) => a.at - b.at))
    noteTurn(
      context,
      session,
      {
        state: t.state,
        at: t.at,
        waits: t.waits,
        started: t.started,
        wakeAt: t.wakeAt,
        answered: used(t),
        call: false,
      },
      now,
    );
  return recordedOf(standing, session);
}

/** POST /usage/claude's body: what one call to Claude used, as the engine read Claude's answer. */
interface ClaudeUsedBody {
  readonly call: string;
  readonly at: number;
  /** The budget that let it go (POST /claude/spend's answer); null: that named none. */
  readonly budgetId: number | null;
  /** null: the call was answered with an error, and used nothing. */
  readonly usage: Session.CallTokens | null;
  /** Which of its container's reports it is. */
  readonly mark: Budget.Mark;
}

/** POST /usage/claude's other body: a container's reports are over, and every one was answered. */
interface ClaudeOverBody {
  readonly over: string;
}

/** A container's stream, as the engine named it. */
const STREAM = /^[0-9a-f-]{36}$/;

function parseMark(stream: unknown, seq: unknown): Budget.Mark {
  if (typeof stream !== "string" || !STREAM.test(stream))
    throw invalid("stream: the container's, as the engine names it");
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1)
    throw invalid("seq: the report's number, from 1");
  return { stream, seq };
}

function parseClaudeUsed(body: unknown): ClaudeUsedBody | ClaudeOverBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { over } = body;
  if (over !== undefined) {
    if (typeof over !== "string" || !STREAM.test(over))
      throw invalid("over: the container's stream");
    return { over };
  }
  const { call, at, usage } = body;
  const budgetId = body.budgetId ?? null;
  if (!isName(call)) throw invalid("call: the engine's id for it");
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0)
    throw invalid("at: a time");
  if (
    budgetId !== null &&
    (typeof budgetId !== "number" || !isAgentId(budgetId))
  )
    throw invalid("budgetId: whose budget let it go");
  return {
    call,
    at,
    budgetId,
    usage: usage === null ? null : parseCallTokens(usage),
    mark: parseMark(body.stream, body.seq),
  };
}

/**
 * POST /usage/claude: the engine's count of one call its container's agent made to Claude, on its
 * claim for this agent alone. Recorded on the agent's newest session there, whatever its state now (a
 * call that ends as the session stops was still paid for), and spent from the budget that let it go.
 * One that can't be reached gets it later (budget-spend-ops.ts). The engine tells a call's cost until it's
 * answered, in order, so the mark it moves says what's counted, however late one is told again.
 */
async function claudeUsed(
  access: Account.ContextAccess,
  body: ClaudeUsedBody | ClaudeOverBody,
  now: number,
): Promise<void> {
  const { context, rid } = access;
  const { accountId, type } = context.entity;
  if (type !== "Bot" || RunnerOps.containerAgentOf(access) !== accountId)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not this container's agent",
    });
  if ("over" in body) {
    BudgetSpendOps.forgetStream(context, body.over);
    return;
  }
  // Refused by Claude, it used nothing.
  if (body.usage === null) return;
  // Before its budget is set up, its newest: what the call cost waits for that with the rest.
  const session =
    SessionSql.selectLastMetered(context.sql, accountId) ??
    (LedgerSql.isSetUp(context)
      ? undefined
      : SessionSql.selectNewest(context.sql, accountId));
  if (session === undefined)
    throw new HttpError({
      status: 404,
      type: "no-session",
      message: "This agent has no session in githost's container",
    });
  const entries = entriesOf(context, session, "call:" + body.call, body.at, [
    spendOfCall(body.usage),
  ]);
  const { budgetId, mark } = body;
  if (!LedgerSql.isSetUp(context))
    BudgetSpendOps.spendLater(context, { entries, budgetId }, mark);
  else
    try {
      await BudgetSpendOps.spend(context, rid, entries, budgetId, mark);
    } catch (error) {
      // Not counted: the engine tells it again.
      if (!BudgetSpendOps.isCounted(context, mark)) throw error;
      // It's counted here, and goes with the next or within minutes.
      console.error(
        failureLine(
          `usage/claude: telling its budget ${String(accountId)}`,
          error,
        ),
      );
    }
  noteTurn(
    context,
    session,
    { state: "working", at: body.at, answered: true, call: true },
    now,
  );
}

/** Adds up what each key of `used` came to, over its models. */
function byKey(used: readonly Budget.Used[]): Budget.Used[] {
  const sums = new Map<string, Budget.Used>();
  for (const u of used) {
    const was = sums.get(u.key);
    sums.set(u.key, {
      ...u,
      microUsd: (was?.microUsd ?? 0) + u.microUsd,
      firstAt: Math.min(was?.firstAt ?? u.firstAt, u.firstAt),
      lastAt: Math.max(was?.lastAt ?? u.lastAt, u.lastAt),
    });
  }
  return [...sums.values()];
}

/** A page's `limit`, or `otherwise`: 1 to `most`. */
function countOf(
  params: URLSearchParams,
  name: string,
  otherwise: number,
  most: number,
): number {
  const text = params.get(name);
  const count = text === null ? otherwise : Number(text);
  if (!Number.isSafeInteger(count) || count < 1 || count > most)
    throw invalid(name + ": 1 to " + String(most));
  return count;
}

/**
 * GET /usage/goals?limit=: the agent's spend by goal; who may read its budget may read this (1 call
 * for each budget it has spent from but its own).
 */
async function getGoals(
  access: Account.ContextAccess,
  params: URLSearchParams,
): Promise<Session.Goals> {
  await BudgetOps.requireBudgetReader(access);
  const limit = countOf(
    params,
    "limit",
    Session.GOALS_TOP,
    Session.MAX_GOALS_TOP,
  );
  const spent = byKey(
    await BudgetSpendOps.usedOf(access.context, access.rid, { by: "goal" }),
  ).sort((a, b) => b.microUsd - a.microUsd);
  const sum = (of: readonly Budget.Used[]): number =>
    of.reduce((total, u) => total + u.microUsd, 0);
  // The rest: past the goals a budget names of what it carries, each one said.
  const rest = spent.filter((u) => u.key === Budget.USED_REST);
  const said = spent.filter((u) => u.key !== "" && u.key !== Budget.USED_REST);
  // What each was on is for a token that reads what's said of its work: another has them all as one sum.
  const shown = readingOf(access).words ? limit : 0;
  return {
    goals: said.slice(0, shown).map((u) => ({
      goal: u.key,
      microUsd: u.microUsd,
      firstAt: u.firstAt,
      lastAt: u.lastAt,
    })),
    others: sum(said.slice(shown)) + sum(rest),
    notSaid: sum(spent) - sum(said) - sum(rest),
    total: sum(spent),
  };
}

const modelOf = (u: Budget.Used): Session.ModelTokens => ({
  model: u.model,
  uncached: u.uncached,
  cached: u.cached,
  output: u.output,
});

/** GET /usage/days?days=: what the agent used and spent by day; who may read its budget may read this. */
async function getDays(
  access: Account.ContextAccess,
  params: URLSearchParams,
  now: number,
): Promise<Session.Days> {
  await BudgetOps.requireBudgetReader(access);
  const days = countOf(params, "days", Session.DAYS, Session.MAX_DAYS);
  const used = await BudgetSpendOps.usedOf(access.context, access.rid, {
    by: "day",
    since: Ledger.dayOf(now - (days - 1) * Ledger.DAY_MS),
  });
  // A row for each day and model (more than this budget's: those above are read where they're kept).
  countItems(used.length);
  return {
    days: byKey(used)
      .sort((a, b) => (a.key < b.key ? 1 : -1))
      .map(({ key, microUsd }) => ({
        day: key,
        microUsd,
        models: used
          .filter((u) => u.key === key && u.model !== "")
          .map(modelOf)
          .sort((a, b) => (a.model < b.model ? -1 : 1)),
      })),
  };
}

export type { ClaudeUsedBody };
export {
  claudeUsed,
  getDays,
  getGoals,
  modelOf,
  noteTurn,
  parseClaudeUsed,
  parseUsageBody,
  reportUsage,
};
