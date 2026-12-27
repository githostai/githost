// A budget's ledger, added up. Pure: the rows come from ledger-sql.ts, in the order they happened.
//
// A ledger is at the budget's own agent. Money in is positive, money handed on or spent negative, so
// what's left is the sum. Everything a page says of a budget (what was handed on, what each agent or
// issue took, how fast it goes) is worked out here from the same rows, and kept nowhere else.
import { isAgentId } from "@githost/directory/read";
import * as Prices from "../usage/prices.ts";
import * as Budget from "./budget.ts";

const DAY_MS = 86_400_000;
/** What's spent is told on (to an agent's home, an issue's or a rule's repository) at most this often. */
const SPEND_EVERY_MS = 5 * 60_000;
/** Spending is summed in slots this long, and its pace is read from them. */
const SLOT_MS = 300_000;
/** The slots the pace by the hour is taken over: the latest hour it was working. */
const HOUR_SLOTS = 12;
/** The slots in a day. */
const DAY_SLOTS = 288;

/** A row of the ledger (migrations/ledger). */
interface LedgerEntry {
  readonly id: string;
  readonly kind: "open" | "transfer" | "close" | "spend";
  readonly at: number;
  /** A spend of many calls: when the last was. */
  readonly lastAt?: number | null | undefined;
  readonly microUsd: number;
  readonly agentId: number;
  readonly otherId: number | null;
  readonly byId: number | null;
  readonly session: string | null;
  readonly goal: string | null;
  readonly rule: string | null;
  readonly model: string | null;
  readonly uncached: number;
  readonly cached: number;
  readonly output: number;
}

/** A spend: what one model cost an agent, in a call or a turn. */
interface LedgerSpend extends LedgerEntry {
  readonly kind: "spend";
  readonly model: string;
}

/**
 * What an agent has spent from a budget above it since the total began, for one session, goal, rule and
 * model on one day. It sends the budget the total, never what's new, and the budget keeps the larger: one
 * told twice, late or out of order changes nothing.
 */
interface LedgerRun {
  /** Random, so a total begun after a restore is never taken for one begun before it. */
  readonly id: string;
  readonly budgetId: number;
  /** That budget let these calls go, so it takes them even where the agent has a share since. */
  readonly letGo: boolean;
  /** Nothing more is added to it (budget-spend-ops.ts endRuns). */
  readonly ended?: true | undefined;
  readonly at: number;
  readonly lastAt: number;
  readonly session: string | null;
  readonly goal: string | null;
  readonly rule: string | null;
  readonly model: string;
  /** Spent: positive. */
  readonly microUsd: number;
  readonly uncached: number;
  readonly cached: number;
  readonly output: number;
}

/** The most running totals one request carries. */
const MAX_RUNS = 100;

/** What the sums can't be told from entries of many calls, kept beside them. */
interface LedgerStanding {
  readonly exhaustedAt: number | null;
  readonly fundedAt: number;
  readonly eased: { readonly soon: number; readonly day: number };
  readonly slots: readonly (readonly [number, number])[];
}

/** What an agent used on one day in one session, for one goal and rule, on one model. */
interface LedgerUsed {
  readonly day: string;
  readonly agentId: number;
  readonly session: string | null;
  readonly goal: string | null;
  readonly rule: string | null;
  readonly model: string;
  microUsd: number;
  uncached: number;
  cached: number;
  output: number;
  firstAt: number;
  lastAt: number;
}

/** An agent's share of this budget, as it was given and taken back. */
interface LedgerShare {
  /** What it holds now of what was given it: negative, since it left here. */
  net: number;
  /** The entry that gave it a limit of its own; null: it has none from here, or it ended. */
  open: LedgerEntry | null;
}

/**
 * What a ledger's entries before `until` add up to, kept at a close (ledger-sql.ts closeDay): a wake
 * starts from it and adds only what came after. What each agent spent is kept by key beside it
 * (LedgerCarried), and read only when asked.
 */
interface LedgerCarry {
  readonly until: number;
  readonly limited: boolean;
  readonly closedAt: number | null;
  readonly given: number;
  readonly gone: number;
  readonly back: number;
  readonly spent: number;
  readonly sum: number;
  /** Each agent's share that's still given or still has a limit: [agentId, net, open]. */
  readonly shares: readonly (readonly [number, number, LedgerEntry | null])[];
  readonly parts: readonly LedgerPart[];
  readonly lowered: LedgerEntry | null;
  readonly returned: LedgerEntry | null;
  readonly lastGiven: LedgerEntry | null;
  readonly byPerson: boolean;
  /** The models spent on, for those not priced. */
  readonly models: readonly string[];
}

/** A ledger's sums, kept up as entries are added. */
interface LedgerBooks {
  readonly self: number;
  /** Entries before this are in `carry`, not below. */
  readonly until: number;
  /** What the entries before `until` added up to; null: there's no close yet. */
  carry: LedgerCarry | null;
  /** What agents spent before `until`, as asked by agent (LedgerCarried), and kept while these are. */
  readonly carried: Map<number, Budget.Use>;
  /** Every entry since `until` but the spends, oldest first. */
  readonly money: LedgerEntry[];
  /** What was spent since `until`. */
  readonly used: Map<string, LedgerUsed>;
  readonly shares: Map<number, LedgerShare>;
  /** Whose its own money is now (partsOf), by where it came from, since it last had none. */
  readonly parts: Map<number | null, LedgerPart>;
  /** The last time its own was lowered. */
  lowered: LedgerEntry | null;
  /** What was left when its agent retired, as it went on. */
  returned: LedgerEntry | null;
  /** The last money that came into its own. */
  lastGiven: LedgerEntry | null;
  /** A person gave, raised or lowered its own since it last had none. */
  byPerson: boolean;
  /** The models spent on before `until`. */
  readonly models: ReadonlySet<string>;
  /** Spent by slot (SLOT_MS), by its start. */
  readonly slots: Map<number, number>;
  /** Somebody put money in, or a limit on: without, there's none to reach. */
  limited: boolean;
  /** Its agent retired, and what was left went on: nothing more is spent from it. */
  closedAt: number | null;
  /** Its own money, before anything spent or handed on. */
  given: number;
  /**
   * What agents were given and took with them or spent, of shares that have ended. What one hands on
   * before it retires is in here until that one's comes back too.
   */
  gone: number;
  /** What agents sent back beyond what was given from here. */
  back: number;
  spent: number;
  /** Everything added up, its close left out. */
  sum: number;
  /** Since when nothing has been left; null while something is. */
  exhaustedAt: number | null;
  /** When money last came in: that it's spent is said once until it does again. */
  fundedAt: number;
  /**
   * When money last came in and left it no longer running low, at each horizon: that it's low is said
   * once until then, so a sum too small to change it isn't news.
   */
  readonly eased: { soon: number; day: number };
  /** The oldest entry since `until`: once its day can't be spent into, it's closed. null: none. */
  oldest: number | null;
  /**
   * Who was last asked about its running low, and for which money (eased). Forgotten when the
   * object sleeps, and then they're asked again: whoever hears it hears it once (budget-low-ops.ts).
   */
  readonly asked: { soon: number | null; day: number | null; dayAt: number };
}

/** An entry of many calls: its id starts so. */
const CLOSED = "day:";
/** The entry that takes an agent's own budget away while it works on: its id starts so. */
const REMOVED = "removed:";
/** The same, later, for what came back from an agent it had given some, and went on: its id starts so. */
const WENT_ON = REMOVED + "on:";
/**
 * What a retired agent brings its maker that people gave it, apart from its share, which its close brings: its id
 * starts so. It was never here, so it's new money, and nothing that was gone comes back with it.
 */
const PEOPLES = "people:";

const isPeoples = (self: number, e: LedgerEntry): boolean =>
  e.agentId !== self && e.id.startsWith(PEOPLES);

/** Whether an entry of this agent's own takes its budget away, where a retirement's close ends it. */
const isRemoval = (self: number, e: LedgerEntry): boolean =>
  e.kind === "close" && e.agentId === self && e.id.startsWith(REMOVED);

const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);

function newBooks(self: number, carry: LedgerCarry | null = null): LedgerBooks {
  return {
    self,
    until: carry?.until ?? 0,
    carry,
    carried: new Map(),
    money: [],
    used: new Map(),
    shares: new Map(
      (carry?.shares ?? []).map(([agentId, net, open]) => [
        agentId,
        { net, open },
      ]),
    ),
    parts: new Map((carry?.parts ?? []).map((p) => [p.from, p])),
    lowered: carry?.lowered ?? null,
    returned: carry?.returned ?? null,
    lastGiven: carry?.lastGiven ?? null,
    byPerson: carry?.byPerson ?? false,
    models: new Set(carry?.models ?? []),
    slots: new Map(),
    limited: carry?.limited ?? false,
    closedAt: carry?.closedAt ?? null,
    given: carry?.given ?? 0,
    gone: carry?.gone ?? 0,
    back: carry?.back ?? 0,
    spent: carry?.spent ?? 0,
    sum: carry?.sum ?? 0,
    exhaustedAt: null,
    fundedAt: 0,
    eased: { soon: 0, day: 0 },
    oldest: null,
    asked: { soon: null, day: null, dayAt: 0 },
  };
}

function shareOf(books: LedgerBooks, agentId: number): LedgerShare {
  const was = books.shares.get(agentId);
  if (was !== undefined) return was;
  const share: LedgerShare = { net: 0, open: null };
  books.shares.set(agentId, share);
  return share;
}

function addSpend(books: LedgerBooks, e: LedgerEntry): void {
  const microUsd = -e.microUsd;
  // Late, to a day closed already: what it adds is carried there too (ledger-sql.ts merge).
  if (e.at < books.until) {
    books.spent += microUsd;
    return;
  }
  const lastAt = e.lastAt ?? e.at;
  const day = dayOf(e.at);
  const model = e.model ?? "";
  const key = JSON.stringify([
    day,
    e.agentId,
    e.session,
    e.goal,
    e.rule,
    model,
  ]);
  const was = books.used.get(key);
  if (was === undefined)
    books.used.set(key, {
      day,
      agentId: e.agentId,
      session: e.session,
      goal: e.goal,
      rule: e.rule,
      model,
      microUsd,
      uncached: e.uncached,
      cached: e.cached,
      output: e.output,
      firstAt: e.at,
      lastAt,
    });
  else {
    was.microUsd += microUsd;
    was.uncached += e.uncached;
    was.cached += e.cached;
    was.output += e.output;
    was.firstAt = Math.min(was.firstAt, e.at);
    was.lastAt = Math.max(was.lastAt, lastAt);
  }
  books.spent += microUsd;
  if (e.id.startsWith(CLOSED)) return;
  const slot = Math.floor(e.at / SLOT_MS) * SLOT_MS;
  books.slots.set(slot, (books.slots.get(slot) ?? 0) + microUsd);
}

/** Add one entry to the sums: of this ledger's own money, or of an agent's share of it. */
function add(books: LedgerBooks, e: LedgerEntry): void {
  if (e.at >= books.until && (books.oldest === null || e.at < books.oldest))
    books.oldest = e.at;
  if (e.kind === "spend") addSpend(books, e);
  else {
    books.money.push(e);
    if (e.agentId === books.self) noteOwn(books, e);
    if (e.agentId === books.self) {
      if (isRemoval(books.self, e)) {
        // What went on takes no limit away: one it was given in the same millisecond may be read before it.
        if (!e.id.startsWith(WENT_ON)) books.limited = false;
      } else if (e.kind === "close") {
        books.closedAt = e.at;
        return;
      }
      if (e.kind === "open") books.limited = true;
      books.given += e.microUsd;
    } else if (isPeoples(books.self, e)) {
      books.back += e.microUsd;
      // Still people's: a person's lowering takes it first, and its own retirement says it again. Nobody set a
      // limit here with it (byPerson). One it only went through has no part of it.
      if (books.limited) {
        const was = books.parts.get(null);
        books.parts.set(null, {
          from: null,
          by: null,
          microUsd: (was?.microUsd ?? 0) + e.microUsd,
          since: was?.since ?? e.at,
        });
      }
    } else {
      const share = shareOf(books, e.agentId);
      share.net += e.microUsd;
      if (e.kind === "open") share.open = e;
      if (e.kind === "close" || share.net > 0) {
        // What it was given and didn't bring back is gone; what it brings beyond that was gone
        // before, with an agent that had handed it on, or else is money in.
        const found = Math.min(books.gone, Math.max(0, share.net));
        books.gone += Math.max(0, -share.net) - found;
        books.back += Math.max(0, share.net) - found;
        share.net = 0;
        if (e.kind === "close") share.open = null;
      }
    }
  }
  books.sum += e.microUsd;
  const left = leftOf(books);
  books.exhaustedAt =
    left !== null && left <= 0 ? (books.exhaustedAt ?? e.at) : null;
  if (e.kind === "spend" || e.microUsd <= 0) return;
  books.fundedAt = Math.max(books.fundedAt, e.at);
  const low = Budget.lowOf(stateOf(books), paceOf(books, e.at));
  if (!low.soon) books.eased.soon = books.fundedAt;
  if (!low.day) books.eased.day = books.fundedAt;
}

/** Keep up whose its own money is, and what last happened to it. */
function noteOwn(books: LedgerBooks, e: LedgerEntry): void {
  // What only went through it is nobody's part of its own.
  if (e.id.startsWith(WENT_ON)) return;
  if (isRemoval(books.self, e)) {
    books.parts.clear();
    books.byPerson = false;
    return;
  }
  if (!isAgentId(e.byId ?? e.otherId ?? 0)) books.byPerson = true;
  if (e.microUsd > 0) books.lastGiven = e;
  if (e.kind === "close") {
    books.returned = e;
    return;
  }
  if (e.kind === "transfer" && e.microUsd < 0) books.lowered = e;
  const was = books.parts.get(e.otherId);
  books.parts.set(e.otherId, {
    from: e.otherId,
    by:
      e.otherId === null
        ? null
        : e.microUsd > 0 || was === undefined
          ? (e.byId ?? e.otherId)
          : was.by,
    // A person's lowering may take more than people gave: what was nobody's part (takenBy).
    microUsd:
      e.otherId === null && e.kind === "transfer"
        ? Math.max(0, (was?.microUsd ?? 0) + e.microUsd)
        : (was?.microUsd ?? 0) + e.microUsd,
    since: was?.since ?? e.at,
  });
}

/** What the books add up to, to start from at `until` (ledger-sql.ts closeDay). */
const carryOf = (books: LedgerBooks, until: number): LedgerCarry => ({
  until,
  limited: books.limited,
  closedAt: books.closedAt,
  given: books.given,
  gone: books.gone,
  back: books.back,
  spent: books.spent,
  sum: books.sum,
  shares: [...books.shares]
    .filter(([, s]) => s.net !== 0 || s.open !== null)
    .map(([agentId, s]) => [agentId, s.net, s.open] as const),
  parts: [...books.parts.values()],
  lowered: books.lowered,
  returned: books.returned,
  lastGiven: books.lastGiven,
  byPerson: books.byPerson,
  models: [
    ...new Set([
      ...books.models,
      ...[...books.used.values()].map((u) => u.model),
    ]),
  ].filter((m) => m !== ""),
});

/** What's kept beside the entries. */
const standingOf = (books: LedgerBooks, now: number): LedgerStanding => ({
  exhaustedAt: books.exhaustedAt,
  fundedAt: books.fundedAt,
  eased: { ...books.eased },
  slots: [...books.slots].filter(([at]) => at > now - DAY_SLOTS * SLOT_MS),
});

/** Put back what was kept beside the entries, once they're added up. */
function restand(books: LedgerBooks, was: LedgerStanding): void {
  books.exhaustedAt = was.exhaustedAt;
  books.fundedAt = was.fundedAt;
  books.eased.soon = was.eased.soon;
  books.eased.day = was.eased.day;
  books.slots.clear();
  for (const [at, microUsd] of was.slots) books.slots.set(at, microUsd);
}

/** What's left to spend or hand on; null: no limit. Its agent's retirement doesn't change it. */
const leftOf = (books: LedgerBooks): number | null =>
  books.limited ? books.sum : null;

/** Since when nothing may be spent from it: nothing left, or its agent retired; null while it may. */
const spentAt = (books: LedgerBooks): number | null =>
  books.closedAt ?? books.exhaustedAt;

/** The budget as it's shown: left = budget − spent − allotted. */
function stateOf(books: LedgerBooks): Budget.State {
  let allotted = 0;
  for (const { net } of books.shares.values()) allotted += Math.max(0, -net);
  const unpriced = new Set<string>();
  for (const model of [
    ...books.models,
    ...[...books.used.values()].map((u) => u.model),
  ])
    if (model !== "" && !Prices.priceOf(model).known) unpriced.add(model);
  return {
    budget: books.limited ? books.given + books.back : null,
    spent: books.spent + books.gone,
    allotted,
    unpriced: [...unpriced].slice(0, Budget.MAX_UNPRICED),
    exhaustedAt: books.exhaustedAt,
  };
}

/** Each slot it was spent from in the last day, by its start, newest first; older ones are let go. */
function daySlotsOf(books: LedgerBooks, now: number): Budget.Slot[] {
  const from = now - DAY_SLOTS * SLOT_MS;
  const slots: Budget.Slot[] = [];
  for (const [at, microUsd] of books.slots)
    if (at > from) slots.push([at, microUsd]);
    else books.slots.delete(at);
  return slots.sort((a, b) => b[0] - a[0]);
}

/** How fast it's going, from each slot it was spent from in the last day. */
function paceOf(books: LedgerBooks, now: number): Budget.Pace {
  return paceOfSlots(daySlotsOf(books, now).map(([, microUsd]) => microUsd));
}

/** The pace slots show, newest first, none older than a day. */
function paceOfSlots(slots: readonly number[]): Budget.Pace {
  const hour = slots.slice(0, HOUR_SLOTS);
  const sum = (a: readonly number[]): number => a.reduce((s, m) => s + m, 0);
  return {
    perHour:
      hour.length === 0
        ? 0
        : Math.round((sum(hour) / hour.length) * HOUR_SLOTS),
    lastDay: sum(slots),
  };
}

/** What one agent has used from it since `until`, by any of its groups `keep` lets through. */
function usedBy(
  books: LedgerBooks,
  agentId: number,
  keep: (u: LedgerUsed) => boolean = () => true,
): LedgerUsed[] {
  return [...books.used.values()].filter(
    (u) => u.agentId === agentId && keep(u),
  );
}

/** A part of the budget's own money, by the budget it came out of. */
interface LedgerPart {
  /** Where it came from, and goes back to; null: people. */
  readonly from: number | null;
  /** The agent that last gave some from there; null: people. */
  readonly by: number | null;
  readonly microUsd: number;
  readonly since: number;
}

/** Whose money it is now, oldest first: what came from each, less what went back, since it last had none. */
const partsOf = (books: LedgerBooks): LedgerPart[] => [...books.parts.values()];

/** What a lowering takes, and from whom. */
interface LedgerTaken {
  readonly part: LedgerPart;
  readonly microUsd: number;
}

/**
 * Take up to `amount` of the parts `may` allows: people's first, then the agents', newest first. What
 * they don't hold isn't taken.
 */
function take(
  parts: readonly LedgerPart[],
  amount: number,
  may: (part: LedgerPart) => boolean,
): LedgerTaken[] {
  let rest = Math.max(0, amount);
  return parts
    .filter((p) => may(p) && p.microUsd > 0)
    .sort((a, b) =>
      a.from === null ? -1 : b.from === null ? 1 : b.since - a.since,
    )
    .flatMap((part) => {
      const microUsd = Math.min(part.microUsd, rest);
      rest -= microUsd;
      return microUsd > 0 ? [{ part, microUsd }] : [];
    });
}

/**
 * The ledger since `until` as a page reads it: each movement of money, and what each agent spent in a
 * session on a day.
 */
function linesOf(books: LedgerBooks): Budget.Line[] {
  const spends = new Map<string, LedgerEntry>();
  for (const u of books.used.values()) {
    const id = JSON.stringify([u.day, u.agentId, u.session]);
    const was = spends.get(id);
    spends.set(id, {
      id: "spend:" + id,
      kind: "spend",
      at: Math.max(was?.at ?? 0, u.lastAt),
      microUsd: (was?.microUsd ?? 0) - u.microUsd,
      agentId: u.agentId,
      otherId: null,
      byId: null,
      session: u.session,
      goal: null,
      rule: null,
      model: null,
      uncached: (was?.uncached ?? 0) + u.uncached,
      cached: (was?.cached ?? 0) + u.cached,
      output: (was?.output ?? 0) + u.output,
    });
  }
  const rows = [...books.money, ...spends.values()].sort((a, b) =>
    a.at !== b.at ? a.at - b.at : a.id < b.id ? -1 : 1,
  );
  // Each told with the budget before and after it, so a page of it explains itself.
  const running = newBooks(books.self, books.carry);
  // A closed day's first line follows the close before it.
  let before: Budget.After | null = null;
  if (books.carry !== null) {
    const { budget, spent, allotted } = stateOf(running);
    before = { budget, spent, allotted };
  }
  return rows.map((e) => {
    add(running, e);
    const { budget, spent, allotted } = stateOf(running);
    const after = { budget, spent, allotted };
    const line = lineOf(books.self, e, after, before);
    before = after;
    return line;
  });
}

/** What an entry is called on a page. */
function kindOf(self: number, e: LedgerEntry): Budget.Kind {
  if (e.kind === "spend") return "spend";
  if (e.agentId === self) {
    if (e.id.startsWith(WENT_ON)) return "return";
    if (isRemoval(self, e)) return "removed";
    if (e.kind === "open") return "set";
    if (e.kind === "close") return "return";
    if (e.microUsd >= 0) return "fund";
    return e.otherId === null ? "set" : "return";
  }
  if (isPeoples(self, e)) return "left";
  if (e.kind === "close") return "returned";
  return e.microUsd > 0 ? "release" : "allot";
}

function lineOf(
  self: number,
  e: LedgerEntry,
  after: Budget.After,
  before: Budget.After | null,
): Budget.Line {
  const kind = kindOf(self, e);
  return {
    id: e.id,
    at: e.at,
    kind,
    amount:
      kind === "set"
        ? (after.budget ?? 0)
        : kind === "removed"
          ? Math.max(0, -e.microUsd)
          : Math.abs(e.microUsd),
    by: e.byId,
    other:
      e.agentId === self ? (e.kind === "spend" ? null : e.otherId) : e.agentId,
    session: e.session,
    uncached: e.uncached,
    cached: e.cached,
    output: e.output,
    ...after,
    before: kind === "spend" ? null : before,
  };
}

/** An entry with no spend in it. */
function moneyEntry(
  e: Pick<LedgerEntry, "id" | "at" | "microUsd" | "agentId"> & {
    readonly kind: "open" | "transfer" | "close";
    readonly otherId?: number | null;
    readonly byId?: number | null;
  },
): LedgerEntry {
  return {
    otherId: null,
    byId: null,
    session: null,
    goal: null,
    rule: null,
    model: null,
    uncached: 0,
    cached: 0,
    output: 0,
    ...e,
  };
}

/** Micro-dollars by what they went to: {goalKey: microUsd}, "" for no goal. */
type LedgerSpentOn = Readonly<Record<string, number>>;

/** The goals one telling names, those most was spent on; the rest are told as one, UNNAMED. */
const TOLD_GOALS = 5;
/** What was spent on goals nobody named: no goal's key (goalKey), and not "", which is no goal. */
const UNNAMED = "?";

/** `on` with what `entries` spent. */
function addSpentOn(
  on: LedgerSpentOn,
  entries: readonly LedgerEntry[],
): LedgerSpentOn {
  const all: Record<string, number> = { ...on };
  for (const e of entries) {
    const goal = e.goal ?? "";
    all[goal] = (all[goal] ?? 0) - e.microUsd;
  }
  return all;
}

/** `on` as a telling carries it: at most TOLD_GOALS and UNNAMED, the most first. */
function mostSpentOn(
  on: LedgerSpentOn,
): { readonly goal: string; readonly microUsd: number }[] {
  const all = Object.entries(on)
    .map(([goal, microUsd]) => ({ goal, microUsd }))
    .filter((o) => o.microUsd > 0)
    .toSorted((a, b) => b.microUsd - a.microUsd);
  const rest = all.slice(TOLD_GOALS).reduce((n, o) => n + o.microUsd, 0);
  return rest === 0
    ? all
    : [...all.slice(0, TOLD_GOALS), { goal: UNNAMED, microUsd: rest }];
}

export type {
  LedgerBooks as Books,
  LedgerCarry as Carry,
  LedgerEntry as Entry,
  LedgerPart as Part,
  LedgerRun as Run,
  LedgerSpend as Spend,
  LedgerSpentOn as SpentOn,
  LedgerStanding as Standing,
  LedgerTaken as Taken,
  LedgerUsed as Used,
};
export {
  MAX_RUNS,
  SPEND_EVERY_MS,
  CLOSED,
  REMOVED,
  WENT_ON,
  PEOPLES,
  DAY_MS,
  SLOT_MS,
  add,
  addSpentOn,
  mostSpentOn,
  carryOf,
  dayOf,
  leftOf,
  linesOf,
  moneyEntry,
  newBooks,
  daySlotsOf,
  paceOf,
  paceOfSlots,
  partsOf,
  restand,
  spentAt,
  standingOf,
  stateOf,
  take,
  usedBy,
};
