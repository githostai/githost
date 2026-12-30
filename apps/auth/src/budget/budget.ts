// The budget aspect's wire types: what an agent may spend, what it spent and what it handed to other
// agents, in micro-dollars, with the ledger that explains them
// (docs/contributing/agents.md). Notional USD at list prices: githost bills nobody for it. Money is
// integer micro-dollars throughout (1 USD = 1_000_000), so sums never drift.
//
// A budget belongs to one agent and covers the agents under it, unless one is given its own share
// (ledger.ts). It stops them once it's spent, never before.
import type * as Audit from "@githost/lib/audit";
import type * as Gather from "./gather.ts";
import type * as Ledger from "./ledger.ts";

/** Ledger lines one page lists when none is asked, and the most it lists. */
const LEDGER_PAGE = 30;
const MAX_LEDGER_PAGE = 100;
/** Unknown model ids a state names at most. */
const MAX_UNPRICED = 8;
/**
 * The key of what a question by goal sums past the goals it names: an agent's spend on the rest of them
 * (budget-spend-ops.ts carriedFor). No goal is called so.
 */
const USED_REST = "\u0000rest";
/** The most one funding moves: a million USD, a guard against a typo. */
const MAX_AMOUNT = 1_000_000 * 1_000_000;

/** Its money runs out soon with less than this much work left, in hours at its pace. */
const SOON_HOURS = 0.75;
/** How long after an agent above could cover a day before they're asked again. */
const ASK_AGAIN_MS = 3_600_000;

/**
 * The most accounts one question is passed on to: each is one that has changed whose budget it spends
 * from since the last time it was asked, so it's nearly always one, and two just after a change.
 */
const MAX_PASSES = 6;

interface BudgetState {
  /** Micro-dollars; null: no budget of its own (it spends from one above it, or has no limit). */
  readonly budget: number | null;
  readonly spent: number;
  readonly allotted: number;
  /** Model ids priced at the dearest known model. */
  readonly unpriced: readonly string[];
  /** Since when nothing has been left of it; null while something is. */
  readonly exhaustedAt: number | null;
}

/** A ledger line, as a page names it. */
type BudgetKind =
  | "set"
  | "spend"
  | "allot"
  | "release"
  | "fund"
  | "return"
  | "returned"
  /** What people had given an agent that retired, and it left to this one. */
  | "left"
  | "removed";

/** The budget, spent and allotted a ledger line leaves: the state after it. */
interface BudgetAfter {
  readonly budget: number | null;
  readonly spent: number;
  readonly allotted: number;
}

/**
 * A movement of money, or what an agent spent in one session on one day, with the state after it and
 * before it, so a change reads on its own (what a set moved the budget from). `before` is null for a
 * spend, which gathers many calls, and for the first line.
 */
interface BudgetLine extends BudgetAfter {
  readonly id: string;
  readonly at: number;
  readonly kind: BudgetKind;
  readonly amount: number;
  /** The account that acted; null for a spend. */
  readonly by: number | null;
  /** The other account it was with: the agent given or giving back, or that spent; null: this one. */
  readonly other: number | null;
  /** The session a spend was in; null for every other kind. */
  readonly session: string | null;
  /** A spend's tokens: read afresh, read from the cache, and written. */
  readonly uncached: number;
  readonly cached: number;
  readonly output: number;
  readonly before: BudgetAfter | null;
}

/** Five minutes' spending: when they began, and the micro-dollars spent in them. */
type BudgetSlot = readonly [at: number, microUsd: number];

/** How fast a budget is being spent, in micro-dollars. */
interface BudgetPace {
  /** By the hour while it works: over the latest hour of slots it spent in, however long ago. */
  readonly perHour: number;
  /** In the last day, by the clock. */
  readonly lastDay: number;
}

/**
 * How far ahead the money is looked at: 45 minutes of its work, or a day by the clock; or it's spent
 * now, told up the same way to whoever can fund it.
 */
type BudgetHorizon = "soon" | "day" | "spent";

/** Telling that it's running low or spent: one step up from the budget's agent (budget-low-ops.ts). */
interface BudgetLowMessage {
  readonly type: "budget/low";
  readonly horizon: BudgetHorizon;
  /** When money last came in (spent), or last eased it (Ledger.Books): more since, and this is over. */
  readonly funded: number;
  /** Which of the agent's chain is asked, its maker first. */
  readonly hop: number;
  /** The last agent asked, which couldn't cover it: whose budget the next one can add to. */
  readonly via: string | null;
  /** Failures at this hop before this one. */
  readonly tries?: number | undefined;
}

/** The budget was used up by an agent at work on an issue: tell that issue's repository. */
interface BudgetSpentMessage {
  readonly type: "budget/spent";
  /** Session.goalKey, naming an issue. */
  readonly goal: string;
  /** Who was at work on it. */
  readonly agentId: number;
  /** Its chain, its maker first. */
  readonly chain: readonly number[];
  /** When money last came in: it's said once until more does. */
  readonly funded: number;
}

/** GET /budget/spare: whether an agent can act on money now, and what it could hand on. */
interface BudgetSpare {
  readonly login: string;
  readonly able: boolean;
  /** It isn't at work and won't be until somebody starts it, so money doesn't help it hand any on. */
  readonly stopped: boolean;
  /** Whose budget that comes out of, its own or one above it. */
  readonly budgetId: number;
  /** null: no limit. */
  readonly spare: number | null;
}

/**
 * GET /budget/above: what an agent spends from with no budget of its own, as it stands now. Null: nothing
 * above it has a budget, so nothing limits it.
 */
interface BudgetNext {
  readonly budgetId: number;
  /** What's left of it, in micro-dollars; never less than 0. */
  readonly left: number;
}
interface BudgetNextAnswer {
  readonly next: BudgetNext | null;
}

/** A budget that was spent has something left again: tell the agents that spent from it, a page a time. */
interface BudgetRaisedMessage {
  readonly type: "budget/raised";
  /** The agents are taken in id order, past this one. */
  readonly after: number;
  /** Failures on this page before this one. */
  readonly tries?: number | undefined;
  /** Those of the page that didn't answer, once the rest have heard and the next page is queued. */
  readonly only?: readonly number[] | undefined;
  /** When its first page was told: the same for every page and try. Not yet, where it's left out. */
  readonly at?: number | undefined;
}

/**
 * Tell the agent its budget was funded, set or lowered, from its queue: the act answers without
 * waiting on its Inbox. Its title is written when the act is, as it stood then.
 */
interface BudgetTellMessage {
  readonly type: "budget/tell";
  readonly to: number;
  /** `settled`: to a person, that what they were asked for is over (settleAsk). */
  readonly news: "exhausted" | "funded" | "lowered" | "settled";
  readonly by: number | null;
  readonly title: string;
  readonly at: number;
  /** Failures before this one. */
  readonly tries?: number | undefined;
}

/**
 * The agent slept with its budget spent, was given more, and a start was to follow (FundBody's `starts`): while this waits,
 * that start may go over the session it sleeps in. Its time come and the session still asleep as it was, the start never
 * came or was refused, so the agent hears of its money after all, which wakes it.
 */
interface BudgetStartsMessage {
  readonly type: "budget/starts";
  readonly session: string;
  /** Since when it slept. */
  readonly since: number;
  readonly by: number | null;
  readonly title: string;
  readonly at: number;
}

/** Money on its way to another budget: it left the payer's ledger in the same transaction. */
interface BudgetLandMessage {
  readonly type: "budget/land";
  readonly to: number;
  readonly entry: Ledger.Entry;
  /** Only where this entry stands: what this one takes back. */
  readonly undoes?: string | undefined;
  /** The act that moved it, where one was in force: the land joins it (githost#732). */
  readonly cause?: Audit.Cause | undefined;
  /** Its budget was taken away, by whom, and whether it was spent: it hears once this lands. */
  readonly removed?:
    | {
        readonly by: number;
        readonly wasSpent: boolean;
        /** It hears later, with everyone under the same agent (githost#1139). */
        readonly quiet?: true | undefined;
      }
    | undefined;
  /** Failures before this one. */
  readonly tries?: number | undefined;
}

/** Take back what everyone under this agent hasn't spent, some of them at a time (gather-ops.ts). */
interface BudgetGatherMessage {
  readonly type: "budget/gather";
}

/** What an agent spent before its budget was set up, counted once it is. */
interface BudgetSpendMessage {
  readonly type: "budget/spend";
  readonly budgetId: number | null;
  readonly entries: readonly Ledger.Entry[];
  /** Failures before this one. */
  readonly tries?: number | undefined;
}

/** Tell the agent's home its spend as it stands (budget-told-ops.ts). */
interface BudgetToldMessage {
  readonly type: "budget/told";
}

/** Close the spends of days gone by, one entry for each agent, session, goal, rule and model. */
interface BudgetCloseMessage {
  readonly type: "budget/close";
}

/** POST /budget/above, at an agent: a budget it spent from has something left again. */
interface BudgetAboveBody {
  readonly budgetId: number;
  /** What's left of it; null: no limit. */
  readonly left: number | null;
  /** The raise's one time: told again, an agent that has heard of it drops it. */
  readonly at: number;
}

/** GET /budget?before=&limit=&spent_since=. */
interface BudgetView {
  readonly state: BudgetState;
  /**
   * What of `state.spent` was other agents': those below it that spend from its budget, or did, and what one that
   * had its own had spent when it gave the rest back. 0 with no budget of its own.
   */
  readonly spentBelow: number;
  /**
   * With `spent_since`, a quarter hour's start: what every agent below it spent since then, whichever budget it came
   * from, as the page that lists them counts it; `since` is when counting began. Absent: not asked, or its owner's home
   * couldn't say.
   */
  readonly below?:
    | { readonly microUsd: number; readonly since: number | null }
    | undefined;
  readonly pace: BudgetPace;
  /**
   * What it spent in each five minutes of the last day that it spent in, the pace's own figures, newest
   * first: so a page can say what went since a moment (an agent's last push, say) to five minutes.
   */
  readonly slots: readonly BudgetSlot[];
  /** It has less than 45 minutes of work left, as of now; null: it has more. */
  readonly lowAt: number | null;
  readonly ledger: readonly BudgetLine[];
  /** The `before` for the next page; null: the last. */
  readonly next: number | null;
  /** Whose money its budget is, oldest first: an agent's id, or null for people's, and how much. */
  readonly funded: readonly {
    readonly by: number | null;
    readonly part: number;
  }[];
  /** Whose budget it would spend from now; its own id when it has one. */
  readonly spendsFrom: number;
  /** What was used besides model calls, over the agents and the span that `state.spent` covers. Absent: its owner's home couldn't say, which isn't none. */
  readonly time?: BudgetTime | undefined;
  /** What its agents haven't spent is being taken back to it, and its number isn't set yet; absent when not. */
  readonly gathering?: Gather.View | undefined;
  /** What its number was set without, the last time that was done: it may come back on top. Absent when nothing. */
  readonly gatheredWithout?: Gather.Missing | undefined;
}

/** Hours and minutes, not money: nothing holds an agent to them (githost#456). */
interface BudgetTime {
  /** How long machines of githost's were up, waiting included. A person's own computer or codespace isn't one. */
  readonly machineMs: number;
  /** The CI of the runs these agents set going, as a plan counts it: each job up to a whole minute. */
  readonly ciSeconds: number;
  /** The part of each that's this agent's own: the rest is of agents below it that spend from its budget. */
  readonly own: { readonly machineMs: number; readonly ciSeconds: number };
  /** When counting began, where the spend goes back further; null: it's all counted. */
  readonly since: number | null;
}

/** PUT /budget/children/:id: hand an agent an amount of this agent's budget. */
interface BudgetAllotBody {
  readonly amount: number;
  /** The agent's own budget as whoever raised it saw it: changed since, nothing moves (409). */
  readonly was?: number | null | undefined;
  /** As BudgetFundBody's: a retry neither allots nor funds twice. */
  readonly key?: string | undefined;
}

/** More than the giver's budget has left: nothing moved. */
interface BudgetShort {
  readonly allotted: false;
  /** The most it could hand on now. */
  readonly short: number;
}

/** PUT /budget/children/:id's answer. */
type BudgetAllotted =
  | {
      readonly allotted: true;
      /** The giver's budget after it. */
      readonly state: BudgetState;
      /**
       * The agent as its funding left it. Null: the money has left the giver's budget and is still on its way (the
       * queue sends it until it lands), so asking again under no key would hand on as much again.
       */
      readonly child: BudgetFunded | null;
    }
  | BudgetShort;

/** POST /budget/fund. */
interface BudgetFundBody {
  readonly amount: number;
  /** Its budget as the funder saw it: changed since, nothing moves (409). Absent: added to any. */
  readonly was?: number | null | undefined;
  /**
   * The client's Idempotency-Key: the same funding again, by the same funder, applies once and
   * then answers with the budget as it stands (`replayed`). Another amount or agent under it is 422.
   */
  readonly key?: string | undefined;
  /**
   * The funder starts the agent next: asleep, it isn't told of the money, which would wake it as it was before the start
   * says what it's to run as (githost#1185). It reads its budget as it starts.
   */
  readonly starts?: true | undefined;
}

/** POST /budget/fund's answer: whether a session stopped for its budget resumed. */
interface BudgetFunded {
  readonly state: BudgetState;
  readonly resumed: boolean;
  /** This funding was made before: nothing moved now, and `state` is the budget as it stands. */
  readonly replayed?: true | undefined;
}

/** POST /budget/fundable, at an agent another would fund: may it, and has it a limit of its own already. */
interface BudgetFundableBody {
  readonly was?: number | null | undefined;
  /** The funding's entry: landed already, the rest isn't judged again. */
  readonly id: string;
}

interface BudgetFundable {
  readonly limited: boolean;
}

/** POST /budget/give, at the budget an agent hands money on from. */
interface BudgetGiveBody {
  /** The agent handing it on, and its chain. */
  readonly giver: number;
  readonly chain: readonly number[];
  /** As the one it's for writes it: money in. */
  readonly entry: Ledger.Entry;
  /** Send it on from here too, should the giver not get to; not for an agent still being made. */
  readonly land: boolean;
}

/** What a budget further on answers: it isn't the one to ask, and who is. */
interface BudgetAsk {
  readonly ask: number;
  /** The asker has its own share, opened by this entry. */
  readonly open?: Ledger.Entry | undefined;
}

type BudgetGiven =
  | BudgetAsk
  | BudgetShort
  | { readonly allotted: true; readonly state: BudgetState };

/** POST /budget/land: money from another budget. */
interface BudgetLandBody {
  readonly entry: Ledger.Entry;
  readonly undoes?: string | undefined;
  /** The act that moved it: its audit entry here joins that act, by whoever began it and through what. */
  readonly cause?: Audit.Cause | undefined;
}

/** POST /budget/land's answer. */
type BudgetLanded = BudgetAsk | BudgetFunded;

/** An Idempotency-Key: 1 to 255 printable ASCII characters, as Stripe's and GitHub's are. */
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,255}$/;

/**
 * PUT /budget: set the agent's budget to `budget`, or to what's gone and `more`, as whoever set it saw it
 * was (`was`). It moves only from `was`, so two who set it at once can't both act on what neither saw.
 * `budget` null takes it away: the agent spends from its maker's, or with no limit where a person made it.
 */
type BudgetSetBody = BudgetSetToBody | BudgetSetMoreBody;

interface BudgetSetToBody {
  readonly budget: number | null;
  readonly was: number | null;
}

/** What it may still spend, in micro-dollars, whatever is gone by the time it's set. */
interface BudgetSetMoreBody {
  readonly more: number;
  readonly was: number | null;
  /**
   * Everyone under it gives back what they haven't spent, and spends from this one: a person's alone
   * (gather-ops.ts). It's set once that's done, after the answer.
   */
  readonly takeBack: boolean;
}

/**
 * What a set did. `set` false: it had changed from `was`, and nothing moved; `state` is as it stands.
 * `floor`: what it had spent and handed on, which a lower number was set to instead. `back`: of a
 * lowering, what went back to the agents that gave it; the rest was what people gave. `resumed`: it
 * goes on at once; one that spends from its maker's budget again goes on when that hears. `gathering`:
 * what its agents haven't spent is being taken back first (`takeBack`), and nothing is set yet.
 */
type BudgetSetAnswer =
  | { readonly set: false; readonly state: BudgetState }
  | BudgetHasSet;

interface BudgetHasSet {
  readonly set: true;
  readonly state: BudgetState;
  readonly floor: boolean;
  readonly back: number;
  readonly resumed: boolean;
  readonly gathering?: true | undefined;
}

/** Who last lowered an agent's budget, and when. */
interface BudgetLowered {
  readonly by: number;
  readonly at: number;
}

/** What an agent used: its cost, and its tokens by what they cost. */
interface BudgetTokens {
  readonly uncached: number;
  readonly cached: number;
  readonly output: number;
}
interface BudgetUse extends BudgetTokens {
  readonly microUsd: number;
}

/** POST /budget/below/ask, at the budget an agent spends from. */
interface BudgetBelowBody {
  readonly agentId: number;
  readonly chain: readonly number[];
}

/** POST /budget/below/spend: what an agent spent, for the budget that let it. */
interface BudgetBelowSpendBody extends BudgetBelowBody {
  /** This budget let these calls through, so it takes them even where the agent has a share since. */
  readonly letGo: boolean;
  readonly runs: readonly Ledger.Run[];
}

/** What a budget has of a running total. */
interface BudgetHad extends BudgetUse {
  readonly id: string;
}

/** Who takes them instead, and what this budget has of each already, which is all it will have. */
type BudgetBelowSpendAnswer =
  | (BudgetAsk & { readonly had: readonly BudgetHad[] })
  | BudgetStanding;

/** How a budget stands, to an agent that spends from it. */
interface BudgetStanding {
  readonly budgetId: number;
  readonly state: BudgetState;
  /** Since when nothing may be spent from it; null while it may. */
  readonly spentAt: number | null;
  /** What this agent has used from it. */
  readonly used: BudgetUse;
  readonly lowered: BudgetLowered | null;
}

type BudgetBelowAnswer = BudgetAsk | BudgetStanding;

/**
 * POST /budget/ask's answer, before a call to Claude. `go`: it may, and its cost goes to `budgetId`.
 * `spent`: nothing is left. `ended`: the agent was stopped, or has retired, and no call of its goes,
 * whatever is left. `beyond`: it asks for a model or effort its session's starter may not start agents on.
 */
type BudgetAsked =
  | { readonly kind: "go"; readonly budgetId: number }
  | { readonly kind: "spent" }
  | { readonly kind: "ended"; readonly by: "stop" | "retire" }
  | { readonly kind: "beyond"; readonly message: string };

/**
 * Which of a container's reports one is: the engine numbers each container's (`stream`) from 1 and sends
 * them in order, trying one again until it's answered. So one at or before the last counted is counted
 * already, whenever it comes.
 */
interface BudgetMark {
  readonly stream: string;
  readonly seq: number;
}

/**
 * POST /budget/ask's body: what a message call asks for, as the engine read it; null in either, it
 * named none. Each is held to the limit its session's starter set.
 */
interface BudgetAskBody {
  readonly model: string | null;
  readonly effort: string | null;
}

/** GET /budget/used's `by`: what an agent used from this budget, summed over each of these. */
type BudgetUsedBy = "total" | "session" | "goal" | "day";

/** One sum: its session, goal or day (""  for the total, and for no goal), on one model. */
interface BudgetUsed extends BudgetUse {
  readonly key: string;
  readonly model: string;
  readonly firstAt: number;
  readonly lastAt: number;
}

/** GET /budget/reader: whether the caller may read this agent's budget (program #389). */
interface BudgetReader {
  readonly reader: boolean;
}

/** GET /budget/readers at an owner: which of the agents asked about the caller may read the budget of. */
interface BudgetReaders {
  readonly readers: readonly number[];
}

/** How many agents one readers check may ask about: a page's spenders, at one owner. */
const MAX_READERS = 100;

/** No budget, nothing spent: an agent's state before anything is recorded. */
const NONE: BudgetState = {
  budget: null,
  spent: 0,
  allotted: 0,
  unpriced: [],
  exhaustedAt: null,
};

/** What it may still spend or hand on: budget − spent − allotted; null: unlimited. */
function headroomOf(state: BudgetState): number | null {
  return state.budget === null
    ? null
    : state.budget - state.spent - state.allotted;
}

/**
 * Whether its money is running low, at each horizon. What it handed on isn't there to spend, so it
 * counts neither as left nor as used. Not before it has used half of its own share: given an hour's
 * money, it would be low from its first turn.
 *
 * The 45 minutes and the half were run over six days of this program's own spending (the wiki's
 * What-weve-tried-with-agents-and-what-it-showed, "Warn when about 45 minutes of work is left"):
 * they warned all 12 times an agent with one above it ran out, 23 minutes ahead at the least. An
 * hour warned no better with half as many alerts again; half an hour left one agent 8 minutes. The
 * day is still a guess.
 */
function lowOf(
  state: BudgetState,
  pace: BudgetPace,
): { readonly soon: boolean; readonly day: boolean } {
  const left = headroomOf(state);
  if (left === null || left <= 0 || left > state.spent)
    return { soon: false, day: false };
  return { soon: left < pace.perHour * SOON_HOURS, day: left < pace.lastDay };
}

const isMicros = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** A budget state as a body gives it (an owner's list), or undefined. */
function readState(value: unknown): BudgetState | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const budget: unknown = Reflect.get(value, "budget");
  const spent: unknown = Reflect.get(value, "spent");
  const allotted: unknown = Reflect.get(value, "allotted");
  const unpriced: unknown = Reflect.get(value, "unpriced");
  const exhaustedAt: unknown = Reflect.get(value, "exhaustedAt");
  if (budget !== null && !isMicros(budget)) return undefined;
  if (!isMicros(spent) || !isMicros(allotted)) return undefined;
  if (exhaustedAt !== null && !isMicros(exhaustedAt)) return undefined;
  if (!Array.isArray(unpriced) || unpriced.length > MAX_UNPRICED)
    return undefined;
  const names = unpriced.filter((u): u is string => typeof u === "string");
  if (names.length !== unpriced.length) return undefined;
  return { budget, spent, allotted, unpriced: names, exhaustedAt };
}

/**
 * USD from micro-dollars, for a line a person reads: an amount as it was set or given, to the cent, or
 * as much finer as it was ($0.097, never "$0.10").
 */
const usd = (micros: number): string => {
  const whole = Math.max(0, Math.round(micros));
  return whole % 10_000 === 0
    ? "$" + (whole / 1_000_000).toFixed(2)
    : "$" + (whole / 1_000_000).toFixed(6).replace(/0+$/, "");
};

/** What's spent or left, rounded down to the cent: the words never claim more than is there. */
const usdDown = (micros: number): string =>
  "$" + (Math.floor(Math.max(0, Math.round(micros)) / 10_000) / 100).toFixed(2);

export type {
  BudgetState as State,
  BudgetKind as Kind,
  BudgetAfter as After,
  BudgetLine as Line,
  BudgetTime as Time,
  BudgetView as View,
  BudgetPace as Pace,
  BudgetSlot as Slot,
  BudgetHorizon as Horizon,
  BudgetLowMessage as LowMessage,
  BudgetSpentMessage as SpentMessage,
  BudgetSpare as Spare,
  BudgetNextAnswer as NextAnswer,
  BudgetRaisedMessage as RaisedMessage,
  BudgetStartsMessage as StartsMessage,
  BudgetTellMessage as TellMessage,
  BudgetToldMessage as ToldMessage,
  BudgetLandMessage as LandMessage,
  BudgetSpendMessage as SpendMessage,
  BudgetCloseMessage as CloseMessage,
  BudgetAboveBody as AboveBody,
  BudgetAllotBody as AllotBody,
  BudgetAllotted as Allotted,
  BudgetShort as Short,
  BudgetFundBody as FundBody,
  BudgetFunded as Funded,
  BudgetFundableBody as FundableBody,
  BudgetFundable as Fundable,
  BudgetGiveBody as GiveBody,
  BudgetGiven as Given,
  BudgetAsk as Ask,
  BudgetLandBody as LandBody,
  BudgetLanded as Landed,
  BudgetGatherMessage as GatherMessage,
  BudgetHasSet as HasSet,
  BudgetSetBody as SetBody,
  BudgetSetMoreBody as SetMoreBody,
  BudgetSetAnswer as SetAnswer,
  BudgetLowered as Lowered,
  BudgetTokens as Tokens,
  BudgetUse as Use,
  BudgetUsed as Used,
  BudgetUsedBy as UsedBy,
  BudgetBelowBody as BelowBody,
  BudgetBelowSpendBody as BelowSpendBody,
  BudgetBelowSpendAnswer as BelowSpendAnswer,
  BudgetHad as Had,
  BudgetBelowAnswer as BelowAnswer,
  BudgetStanding as Standing,
  BudgetAsked as Asked,
  BudgetAskBody as AskBody,
  BudgetMark as Mark,
  BudgetReader as Reader,
  BudgetReaders as Readers,
};
export {
  USED_REST,
  ASK_AGAIN_MS,
  IDEMPOTENCY_KEY,
  LEDGER_PAGE,
  MAX_AMOUNT,
  MAX_LEDGER_PAGE,
  MAX_PASSES,
  MAX_READERS,
  MAX_UNPRICED,
  NONE,
  headroomOf,
  lowOf,
  readState,
  usd,
  usdDown,
};
