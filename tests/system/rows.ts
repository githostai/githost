// Rows read and written in Durable Object storage, per use, on a counting serve
// (`GITHOST_COUNT_SUBREQUESTS=1 pnpm serve:system`): each invocation's `rows` span
// (packages/lib/src/row-meter.ts), matched to its class's route table, and summed by route, by
// alarm and by queued message kind. Rows are what Durable Objects bill, and nothing else bounds
// them: the charter bounds subrequests by construction, and this is where a use whose rows grow,
// with history or with a change, shows before production (tests/system/rows.test.ts holds them).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as Auth from "../../apps/auth/src/routes.ts";
import * as Engine from "../../apps/engine/src/routes.ts";
import * as Mcp from "../../apps/mcp/src/routes.ts";
import * as Repo from "../../apps/repo/src/routes.ts";
import type {
  ObjectRows,
  RowCeiling,
} from "../../packages/lib/src/route-table.ts";
import { COUNT_QUERY } from "../../scripts/workers.ts";
import { alarmsQuiet, literals, pathPattern } from "./subrequests.ts";

/** What matching and holding need of a route. */
interface Route {
  readonly method: string;
  readonly path: string;
  readonly rows?: RowCeiling | undefined;
}

/** Each metered class's routes, from its Worker's own table. */
const CLASS_ROUTES: Readonly<Record<string, readonly Route[]>> = {
  ...Repo.OBJECT_ROUTES,
  AccountDomain: Auth.ACCOUNT_ROUTES,
  SessionDomain: Mcp.SESSION_ROUTES,
  EngineDomain: Engine.DOMAIN_ROUTES,
  JobDomain: Engine.JOB_ROUTES,
};

/** Each metered class's own rows (route-table's ObjectRows), from its Worker's own table. */
const OBJECT_ROWS: Readonly<Record<string, ObjectRows>> = {
  ...Repo.OBJECT_ROWS,
  ...Auth.OBJECT_ROWS,
  ...Engine.OBJECT_ROWS,
};

/** Rows and statements. */
export interface Rows {
  readonly read: number;
  /** Rows written, FTS5's shadow-table rows among them (lib row-meter.ts). */
  readonly written: number;
  readonly statements: number;
  /** How many of `written` FTS5 wrote to its own tables, which no cursor reports; 0 where none. */
  readonly fts?: number;
}

/** One invocation's rows, as its span reports them. */
export interface Use extends Rows {
  readonly class: string;
  /** `fetch`, `alarm`, `webSocketMessage`, `rpc <method>`, or `outside` (no entry point metered). */
  readonly kind: string;
  /** The object's name (or the start of its id). */
  readonly object: string;
  readonly method: string | undefined;
  readonly path: string | undefined;
  /** Subtotals by label within it: `message <type>` for each kind of queued message an alarm ran. */
  readonly parts: Readonly<Record<string, Part>>;
  /** Its costliest statements (text cut short), with their rows: where to look when a use grows. */
  readonly top: readonly Statement[];
  /** Its statements whose plans sort, group or scan a table without an index (lib query-plan.ts). */
  readonly plans: readonly Plan[];
  /** Its object's first invocation since construction: it wakes it, and fills what it keeps. */
  readonly first: boolean;
  /** It recorded a migration, which an object does once: held to nothing. */
  readonly migrated: boolean;
  /** The batch items it counted outside its parts (lib countItems): what its ceiling's `each` is for. */
  readonly items: number;
  /** The trace it ran in: an action's requests and every call they made share one; each alarm starts its own. */
  readonly trace?: string | undefined;
  /**
   * In the trace of a Workers Queue's batch: the trace its message was sent in, null when that was
   * before the window (readWindow). Undefined in any other trace.
   */
  readonly sentBy?: string | null | undefined;
  /** The messages it asked to run outside its parts, queued or joined (lib row-meter-part messageHash). */
  readonly queued?: readonly string[] | undefined;
  /** What waited in its object's actor queue when it ended, by message type; undefined for an object without one. */
  readonly waiting?: Waiting | undefined;
  /** The trace's start, ms. */
  readonly start: number;
}

/** Queued messages by type, and how many of each. */
export type Waiting = Readonly<Record<string, number>>;

/** A statement a plan flags: its text (one line, cut short) and what it does without an index. */
export interface Plan {
  readonly sql: string;
  /** `sort` (an ORDER BY no index gives), `group` (GROUP BY or DISTINCT), `scan` (a table read whole). */
  readonly kinds: readonly string[];
}

/**
 * Each statement the round ran whose plan sorts, groups or scans without an index, one key per class,
 * kind and statement: `<class> <kind>: <sql>`, sorted.
 */
export function planKeys(uses: readonly Use[]): string[] {
  const keys = new Set<string>();
  for (const u of uses)
    for (const p of u.plans)
      for (const k of p.kinds) keys.add(`${u.class} ${k}: ${p.sql}`);
  return [...keys].sort();
}

/**
 * The round's flagged statements against the list (rows-plans.json), which only shrinks: `fresh`
 * ones aren't on it and fail; `unseen` ones are on it and the round didn't run them, which is a
 * line to delete once the statement is gone or indexed (the round may just not have reached it).
 */
export function planProblems(
  found: readonly string[],
  listed: readonly string[],
): { fresh: string[]; unseen: string[] } {
  const now = new Set(found);
  const was = new Set(listed);
  return {
    fresh: found.filter((k) => !was.has(k)),
    unseen: listed.filter((k) => !now.has(k)),
  };
}

/** A part of a use: its rows over `runs` runs (messages of one type), and what each run is held to. */
export interface Part extends Rows {
  readonly runs: number;
  /** The batch items those runs counted. */
  readonly items: number;
  readonly ceiling: RowCeiling | undefined;
  /** The queued messages those runs ran (lib row-meter-part messageHash). */
  readonly ran?: readonly string[] | undefined;
  /** The messages those runs asked to run, queued or joined (messageHash). */
  readonly queued?: readonly string[] | undefined;
}

/** What a use is counted under: its class and route, or its class and kind. */
export function useKey(u: Use): string {
  if (u.kind !== "fetch") return `${u.class} ${u.kind}`;
  const route = routeOf(u.class, u.method ?? "", u.path ?? "");
  return `${u.class} ${u.method ?? ""} ${route ?? (u.path ?? "") + " (no route)"}`;
}

/** The route of `cls` a request matches: the one with the most literal segments, as the Domains choose. */
export function routeOf(
  cls: string,
  method: string,
  path: string,
): string | undefined {
  return routeFor(cls, method, path)?.path;
}

/** The route itself, as routeOf finds it. */
function routeFor(
  cls: string,
  method: string,
  path: string,
): Route | undefined {
  const routes = CLASS_ROUTES[cls];
  if (routes === undefined) return undefined;
  const taken = routes.filter(
    (r) => r.method === method && pathPattern(r.path).test(path),
  );
  if (taken.length === 0) return undefined;
  const best = taken.reduce((a, b) =>
    literals(b.path) > literals(a.path) ? b : a,
  );
  return best;
}

/** Ceiling plus floor: what a use with both is held to. */
const plus = (a: RowCeiling, b: RowCeiling): RowCeiling => ({
  read: a.read + b.read,
  written: a.written + b.written,
});

/** What `c` allows `runs` uses given `items` batch items between them, up to its `most` a use. */
const allowed = (c: RowCeiling, runs = 1, items = 0): RowCeiling => {
  const counted = Math.min(items, (c.each?.most ?? 0) * runs);
  return {
    read: c.read * runs + (c.each?.read ?? 0) * counted,
    written: c.written * runs + (c.each?.written ?? 0) * counted,
  };
};

const over = (r: RowCeiling, c: RowCeiling): boolean =>
  r.read > c.read || r.written > c.written;

/** What a wake may read and write where its class declares no more (the wiki's What-githost-may-cost, rule 2). */
const WAKE: RowCeiling = { read: 5, written: 0 };
const NONE: RowCeiling = { read: 0, written: 0 };

const said = (r: RowCeiling, c: RowCeiling): string =>
  `read ${String(r.read)} of ${String(c.read)}, written ${String(r.written)} of ${String(c.written)}`;

/** A statement with its rows: in a finding, where the rows went. `part`: the queued message that ran it. */
export type Statement = Rows & {
  readonly sql: string;
  readonly part?: string;
};

/** A statement as a line names it: its message first, where one ran it. */
export const statementName = (s: Statement): string =>
  s.part === undefined ? s.sql : `[${s.part}] ${s.sql}`;

/**
 * One use the gate fails on, as data: what tests/system/rows.test.ts prints and the pull request's
 * rows check lays out, one line per use (key, measured, ceiling).
 *
 * - `over`: past its declared ceiling (`ceiling`: for a queued message, what its `runs` may together,
 *   and for a batch, its items counted in).
 * - `undeclared`: reached with no ceiling to hold it to: its class declares no ObjectRows, or its
 *   route or message policy declares no `rows`.
 * - `unrouted`: a request in no route of its class's table.
 * - `grows`: its rows per use on the grown repository past its rows on the fresh one (`was`) by more
 *   than GROWTH; `top` then holds each statement's growth per use, not its whole rows.
 */
export interface Finding {
  readonly key: string;
  readonly kind: "over" | "undeclared" | "unrouted" | "grows";
  readonly read: number;
  readonly written: number;
  readonly ceiling?: RowCeiling;
  readonly runs?: number;
  readonly was?: RowCeiling;
  readonly top: readonly Statement[];
}

/** Costliest first: writes, then reads. */
const costliestFirst = (a: RowCeiling, b: RowCeiling): number =>
  b.written !== a.written ? b.written - a.written : b.read - a.read;

/**
 * Each use held to its declared rows (the wiki's What-githost-may-cost, rule 1): one finding per key, its costliest
 * use, for each use over its ceiling or reached with none. A request: its class's `request` rows
 * plus its route's own. An alarm, outside its messages: its class's `alarm` rows. Each queued
 * message: its type's `rows`, per message. Any other entry point (WebSocket handlers, RPC, rows
 * outside any): its class's `other` rows. An object's first invocation since it woke may also read
 * and write its class's `wake`, wherever in it the wake falls. One that records a migration is left
 * out: that's paid once per object, at its size then.
 */
export function findCeilings(uses: readonly Use[]): Finding[] {
  const found = new Map<string, Finding>();
  const add = (f: Finding): void => {
    const id = `${f.kind} ${f.key}`;
    const had = found.get(id);
    if (had === undefined || costliestFirst(had, f) > 0) found.set(id, f);
  };
  // Over on reads alone, the statements that read most: the writes beside them explain nothing.
  const top = (u: Use, rows: RowCeiling, ceiling?: RowCeiling, part?: string) =>
    u.top
      .filter((t) => part === undefined || t.part === part)
      .sort(
        ceiling !== undefined && rows.written <= ceiling.written
          ? (a, b) =>
              b.read === a.read ? b.written - a.written : b.read - a.read
          : costliestFirst,
      )
      .filter((t) => t.read > 0 || t.written > 0)
      .slice(0, ceiling === undefined ? 3 : NAMED);
  for (const u of uses) {
    const key = useKey(u);
    if (u.migrated) continue;
    const own = OBJECT_ROWS[u.class];
    const wake = u.first ? (own?.wake ?? WAKE) : NONE;
    const measured = { key, read: u.read, written: u.written, top: top(u, u) };
    if (own === undefined) add({ ...measured, kind: "undeclared" });
    else if (u.kind === "fetch") {
      const route = routeFor(u.class, u.method ?? "", u.path ?? "");
      if (route === undefined) add({ ...measured, kind: "unrouted" });
      else if (route.rows === undefined)
        add({ ...measured, kind: "undeclared" });
      else {
        const ceiling = plus(
          plus(own.request, allowed(route.rows, 1, u.items)),
          wake,
        );
        const outside = ownRows(u);
        if (over(outside, ceiling))
          add({
            ...measured,
            read: outside.read,
            written: outside.written,
            top: top(u, outside, ceiling),
            kind: "over",
            ceiling,
          });
      }
    } else if (u.kind === "alarm") {
      const outside = ownRows(u);
      const ceiling = plus(allowed(own.alarm, 1, u.items), wake);
      if (over(outside, ceiling))
        add({
          ...measured,
          key: `${key}, outside its messages`,
          read: outside.read,
          written: outside.written,
          top: top(u, outside, ceiling),
          kind: "over",
          ceiling,
        });
    } else if (own.other === undefined)
      add({ ...measured, kind: "undeclared" });
    else if (over(u, plus(own.other, wake)))
      add({
        ...measured,
        top: top(u, u, plus(own.other, wake)),
        kind: "over",
        ceiling: plus(own.other, wake),
      });
    for (const [label, p] of Object.entries(u.parts)) {
      const outside = {
        read: p.read - wake.read,
        written: p.written - wake.written,
      };
      const ceiling =
        p.ceiling === undefined
          ? undefined
          : allowed(p.ceiling, p.runs, p.items);
      const part = {
        key: `${u.class} ${label}`,
        read: p.read,
        written: p.written,
        runs: p.runs,
        top: top(u, outside, ceiling, label),
      };
      if (ceiling === undefined) add({ ...part, kind: "undeclared" });
      else if (over(outside, ceiling)) add({ ...part, kind: "over", ceiling });
    }
  }
  return [...found.values()];
}

/**
 * How much more a use may read or write on the grown repository: a fraction, and rows besides. A
 * statement that scans what history adds, at even two rows an item, passes it.
 */
export const GROWTH = { fraction: 0.05, rows: 30 };

/**
 * Pack upkeep's uses: its jobs run when the repository's packs call for one (pushes since the last,
 * their sizes), not when the round says, so a round sees none, one or two, over however many packs
 * have gathered. Held to their ceilings when they run, and not compared fresh against grown: that
 * comparison would be red or green by chance.
 */
export const upkeep = (key: string): boolean =>
  /^RepoDomain message packs\//.test(key) ||
  key.startsWith("RepoDomain POST /packs/jobs") ||
  key === "EngineDomain alarm" ||
  key === "EngineDomain POST /jobs";

/** Each use as its own rows alone (an alarm's messages, and any part, are counted under their own keys). */
export const ownCost = (uses: readonly Use[]): Use[] =>
  uses.map((u) => ({ ...u, ...ownRows(u) }));

/** Per key: its mean rows per use. */
function means(uses: readonly Use[]): Map<string, RowCeiling> {
  return new Map(
    summarize(ownCost(uses)).map((x) => [
      x.key,
      {
        read: Math.round(x.read.total / x.uses),
        written: Math.round(x.written.total / x.uses),
      },
    ]),
  );
}

/**
 * Per key: the mean rows a use may take for the batch items it had (its ceiling's `each`). A take that hands over 17
 * lines reads more than one that finds none, on a repository of any size, so findGrowth lets the difference through.
 */
function forItems(uses: readonly Use[]): Map<string, RowCeiling> {
  const sums = new Map<string, { runs: number; rows: RowCeiling }>();
  const add = (
    key: string,
    c: RowCeiling | undefined,
    runs: number,
    items: number,
  ): void => {
    const had = sums.get(key) ?? { runs: 0, rows: NONE };
    const its =
      c === undefined
        ? NONE
        : allowed({ ...c, read: 0, written: 0 }, runs, items);
    sums.set(key, { runs: had.runs + runs, rows: plus(had.rows, its) });
  };
  for (const u of uses) {
    const declared =
      u.kind === "fetch"
        ? routeFor(u.class, u.method ?? "", u.path ?? "")?.rows
        : u.kind === "alarm"
          ? OBJECT_ROWS[u.class]?.alarm
          : undefined;
    add(useKey(u), declared, 1, u.items);
    for (const [label, p] of Object.entries(u.parts))
      add(`${u.class} ${label}`, p.ceiling, p.runs, p.items);
  }
  return new Map(
    [...sums].map(([key, { runs, rows }]) => [
      key,
      { read: rows.read / runs, written: rows.written / runs },
    ]),
  );
}

const past = (now: number, was: number): boolean =>
  now > was * (1 + GROWTH.fraction) + GROWTH.rows;

/**
 * Growth the gate doesn't fail on, listed every time it runs (the wiki's What-githost-may-cost, rule 1), so the list
 * shrinks where people can see it as fixes land, and an entry added to rows.json shows in the diff.
 * `why` is rows.json's reason, or pack upkeep's. `was` and `now` are its mean rows per use on the
 * fresh and grown repositories, where both rounds reached it. `grows` says whether it still grows
 * past GROWTH: false is a rows.json entry ready to delete, and undefined means it wasn't measured.
 */
export interface Skipped {
  readonly key: string;
  readonly why: string;
  readonly was?: RowCeiling;
  readonly now?: RowCeiling;
  readonly grows?: boolean;
}

/** What findGrowth fails on, and the known growth it skipped. */
export interface Growth {
  readonly grows: Finding[];
  readonly skipped: Skipped[];
}

const UPKEEP_WHY =
  "pack upkeep: its jobs run when the packs call for one, not when the round says";

/**
 * Each use whose mean rows on the grown repository (`grown`) pass its mean on the fresh one
 * (`fresh`) by more than GROWTH: the storage form of the charter's "no request may make a number
 * of subrequests that grows". What its ceiling allows for each item, it may take for the items it had more of
 * (forItems). Pack upkeep's uses and the growth main already has (`known`,
 * rows.json's `grows`) are skipped, and listed in `skipped` with their numbers.
 */
export function findGrowth(
  fresh: readonly Use[],
  grown: readonly Use[],
  known: Readonly<Record<string, string>> = {},
): Growth {
  const before = means(fresh);
  const after = means(grown);
  const [fewer, more] = [forItems(fresh), forItems(grown)];
  const grows: Finding[] = [];
  const skipped = new Map<string, Skipped>();
  for (const [key, now] of after) {
    const was = before.get(key);
    if (was === undefined) continue;
    const items = (of: "read" | "written"): number =>
      Math.max(0, (more.get(key)?.[of] ?? 0) - (fewer.get(key)?.[of] ?? 0));
    const growing =
      past(now.read - items("read"), was.read) ||
      past(now.written - items("written"), was.written);
    const why = Object.hasOwn(known, key)
      ? (known[key] ?? "")
      : upkeep(key)
        ? UPKEEP_WHY
        : undefined;
    if (why !== undefined)
      skipped.set(key, { key, why, was, now, grows: growing });
    else if (growing)
      grows.push({
        key,
        kind: "grows",
        read: now.read,
        written: now.written,
        was,
        top: topGrowth(fresh, grown, key),
      });
  }
  for (const [key, why] of Object.entries(known))
    if (!skipped.has(key)) skipped.set(key, { key, why });
  return {
    grows,
    skipped: [...skipped.values()].sort((a, b) => a.key.localeCompare(b.key)),
  };
}

/** A skipped growth as a line of the gate's output. */
export function formatSkipped(s: Skipped): string {
  const numbers =
    s.was === undefined || s.now === undefined
      ? "not measured this run"
      : `read ${String(s.was.read)} → ${String(s.now.read)}, written ${String(s.was.written)} → ${String(s.now.written)}${s.grows === false && s.why !== UPKEEP_WHY ? ", no longer grows: delete its rows.json entry" : ""}`;
  return `${s.key}: ${numbers} (${s.why})`;
}

/**
 * How many statements a use over its ceiling names. One over by a single row is explained by its smallest: three
 * named 11 of 18 rows written, and the row too many was in the other 7 (githost#1178, 2026-12-29).
 */
const NAMED = 12;

/** The rows of a use over its ceiling that none of the statements it names read or wrote. */
function unnamed(f: Finding): string[] {
  if (f.kind !== "over") return [];
  const left = (of: "read" | "written"): number =>
    Math.max(0, f[of] - f.top.reduce((n, t) => n + t[of], 0));
  const [read, written] = [left("read"), left("written")];
  return read === 0 && written === 0
    ? []
    : [`    ${String(read)} R ${String(written)} W in no statement named here`];
}

/** A finding as a line of the gate's output, its statements beneath it. */
export function formatFinding(f: Finding): string {
  const runs = f.runs === undefined ? "" : `, ${String(f.runs)} run(s)`;
  const head =
    f.kind === "grows" && f.was !== undefined
      ? `${f.key}: read ${String(f.was.read)} → ${String(f.read)}, written ${String(f.was.written)} → ${String(f.written)}`
      : f.kind === "over" && f.ceiling !== undefined
        ? `${f.key}${runs}: ${said(f, f.ceiling)}`
        : f.kind === "unrouted"
          ? `${f.key}: in no route table (read ${String(f.read)}, written ${String(f.written)})`
          : `${f.key}${runs}: no rows ceiling (read ${String(f.read)}, written ${String(f.written)})`;
  const sign = f.kind === "grows" ? "+" : "";
  return [
    head,
    ...f.top.map(
      (t) =>
        `    ${sign}${String(t.read)} R ${sign}${String(t.written)} W${(t.fts ?? 0) > 0 ? ` (${sign}${String(t.fts)} FTS5)` : ""} ${statementName(t)}`,
    ),
    ...unnamed(f),
  ].join("\n");
}

/**
 * How many of each metered class's routes declare their rows, as a line each. A route with none
 * fails only once a round reaches it, so the rest are held to nothing: this says how many.
 */
export function declaredRoutes(): string[] {
  const line = (name: string, routes: readonly Route[]): string =>
    `${name}: ${String(routes.filter((r) => r.rows !== undefined).length)} of ${String(routes.length)}`;
  return [
    line("every class", Object.values(CLASS_ROUTES).flat()),
    ...Object.entries(CLASS_ROUTES).map(([cls, routes]) => line(cls, routes)),
  ];
}

/**
 * The routes that declare rows and that `uses` (the round on the grown repository) never reached.
 * Another system suite may hold them to their ceilings, but on a small repository: whether their
 * rows grow with history is untested.
 */
export function growthUntested(uses: readonly Use[]): string[] {
  const reached = new Set(uses.map(useKey));
  return Object.entries(CLASS_ROUTES).flatMap(([cls, routes]) =>
    routes
      .filter((r) => r.rows !== undefined)
      .map((r) => `${cls} ${r.method} ${r.path}`)
      .filter((k) => !reached.has(k)),
  );
}

/**
 * findCeilings, as the rows suite's lines: a use with no ceiling fails here, and one over its ceiling
 * fails unless it's within rows-over.json's figure, as in every suite.
 */
export function holdCeilings(
  uses: readonly Use[],
  /** A use or queued message, by key, not held here (one that grows where these uses ran). */
  skip: (key: string) => boolean = () => false,
): string[] {
  const listed = readOver();
  return findCeilings(uses)
    .filter((f) => !withinListed(f, listed) && !skip(f.key))
    .map(formatFinding);
}

/**
 * What a test says of the uses over their ceilings (holdCeilings' lines): them, and what to do. The one
 * who meets it is usually sure of their change, and a bare "69 of 68" asks to be raised by one.
 */
export function overCeilings(over: readonly string[]): string {
  return [
    "rows over their ceilings:",
    ...over,
    "What to do: see whether your change made the use read or write more, and whether it has to. If it does, measure the use where it",
    "costs most (every optional part present, as many items as it may be sent): one run here may not be its worst. Then raise its `rows`",
    "in routes.ts, or in its message's policy, to that figure, with the reason beside it, if the extra rows are few and don't grow with what's",
    'stored. If they grow, bound them. How to measure one: docs/contributing/storage.md, "Declaring and measuring them".',
  ].join("\n");
}

/** Whether a use over its ceiling is within the figure `listed` (rows-over.json) gives it. */
function withinListed(
  f: Finding,
  listed: Readonly<Record<string, RowCeiling>>,
): boolean {
  const may = listed[f.key];
  if (f.kind !== "over" || may === undefined) return false;
  const runs = f.runs ?? 1;
  return f.read <= may.read * runs && f.written <= may.written * runs;
}

/**
 * One action of the round, whole: every request it made, on every object, and every alarm that ran
 * before the serve went quiet after it (the wiki's What-githost-may-cost, rule 1, "a use that reaches several objects
 * is also held as a whole"). Each object's ceiling allows for all its callers, so their sum is
 * looser than the action; this holds the action itself.
 */
export interface ActionCost {
  readonly name: string;
  readonly read: number;
  readonly written: number;
  /** What the action may cost (rows-world.ts Action's `rows`). */
  readonly rows: RowCeiling;
  /** The design's figure, where the action costs more today (Action's `design`). */
  readonly design?: RowCeiling | undefined;
  /** What each use and message of it came to, the most first. */
  readonly shares?: readonly Share[];
  /** The objects that woke in one of its runs, run by run (wokeIn): asleep, each reads itself in again. */
  readonly woke?: readonly (readonly string[])[];
}

/** The objects `uses` woke, each by class and name: evicted after about 10 s alone, one reads its own rows in again. */
export function wokeIn(uses: readonly Use[]): string[] {
  return [
    ...new Set(
      uses.filter((u) => u.first).map((u) => `${u.class} ${u.object}`),
    ),
  ].sort();
}

/**
 * Of an action's `runs`, those that woke the fewest objects (`woke`, run by run): the ones that say what the action
 * costs. An object that slept between two runs reads itself in again, and that's the machine's slowness, not the
 * action's: a push held to 660 rows read 833 once its repository and two Tenants had slept (2026-12-22). One it wakes
 * every time is its own cost, and stays.
 */
export function leastWoken<T>(
  runs: readonly T[],
  woke: readonly (readonly string[])[],
): T[] {
  const count = (i: number): number => woke[i]?.length ?? 0;
  const fewest = Math.min(...runs.map((_run, i) => count(i)));
  return runs.filter((_run, i) => count(i) === fewest);
}

/** Said of an action over its rows, so whoever reads the failure needn't look for this first. */
function formatWoke(runs: readonly (readonly string[])[] = []): string {
  const each = runs.flatMap((woke, i) =>
    woke.length === 0 ? [] : [`run ${String(i + 1)}: ${woke.join(", ")}`],
  );
  return each.length === 0
    ? ""
    : `\n    woke, so read in again (a slow machine leaves time to sleep between runs): ${each.join("; ")}`;
}

/**
 * Everything `uses` read and wrote, together: an action's whole cost. Without the uses, and the
 * queued messages inside an alarm, whose keys `apart` names: those are priced on their own.
 */
export function wholeRows(
  uses: readonly Use[],
  apart: (key: string) => boolean = () => false,
): RowCeiling {
  const shares = wholeShares(uses, apart);
  return {
    read: sum(shares.map((s) => s.read)),
    written: sum(shares.map((s) => s.written)),
  };
}

/** What one use or queued message came to within an action, over all its runs there. */
export interface Share extends RowCeiling {
  readonly key: string;
  readonly runs: number;
}

/**
 * An action's whole cost by use and by queued message, the most rows first, adding up to
 * `wholeRows`: an alarm's share is what it did outside its messages.
 */
export function wholeShares(
  uses: readonly Use[],
  apart: (key: string) => boolean = () => false,
): Share[] {
  const by = new Map<string, Share>();
  const add = (key: string, runs: number, r: RowCeiling): void => {
    if (apart(key)) return;
    const was = by.get(key);
    by.set(key, {
      key,
      runs: (was?.runs ?? 0) + runs,
      read: (was?.read ?? 0) + r.read,
      written: (was?.written ?? 0) + r.written,
    });
  };
  for (const u of uses) {
    // A use priced apart takes its messages with it.
    if (apart(useKey(u))) continue;
    add(useKey(u), 1, ownRows(u));
    for (const [label, p] of Object.entries(u.parts))
      add(`${u.class} ${label}`, p.runs, p);
  }
  return [...by.values()].sort(
    (a, b) => b.read + b.written - (a.read + a.written),
  );
}

/**
 * An action's cost over several runs: each use and message at the least it cost in any run, and
 * nothing for one that some run didn't have. Work on its own timer that lands in a run's window
 * (another object's alarm, a pass delayed from the run before) is left out that way, where the
 * cheapest run as a whole would keep whatever landed in it. `sometimes` names what was left out, at
 * the most it cost, so it's seen: the action's own work that only some runs do (a pass a burst
 * shares) is among it.
 */
export function leastEach(runs: readonly (readonly Share[])[]): {
  readonly read: number;
  readonly written: number;
  readonly shares: Share[];
  readonly sometimes: Share[];
} {
  const keys = new Set(runs.flatMap((r) => r.map((s) => s.key)));
  const shares: Share[] = [];
  const sometimes: Share[] = [];
  const size = (s: Share): number => s.read + s.written;
  for (const key of keys) {
    const each = runs.map((r) => r.find((s) => s.key === key));
    const had = each.filter((s): s is Share => s !== undefined);
    if (had.length < runs.length)
      sometimes.push(had.reduce((a, b) => (size(b) > size(a) ? b : a)));
    else shares.push(had.reduce((a, b) => (size(b) < size(a) ? b : a)));
  }
  const most = (a: Share, b: Share): number => size(b) - size(a);
  return {
    read: sum(shares.map((s) => s.read)),
    written: sum(shares.map((s) => s.written)),
    shares: shares.sort(most),
    sometimes: sometimes.sort(most),
  };
}

/** How many of an action's shares a failure names. */
const SHARES = 12;

const formatShares = (shares: readonly Share[] = []): string =>
  shares
    .slice(0, SHARES)
    .map(
      (s) =>
        `\n    ${String(s.read)} R ${String(s.written)} W  ${s.key}${s.runs === 1 ? "" : ` ×${String(s.runs)}`}`,
    )
    .join("");

/** Each action over its own ceiling, as a line. */
export function actionsOver(costs: readonly ActionCost[]): string[] {
  return costs
    .filter((c) => c.read > c.rows.read || c.written > c.rows.written)
    .map(
      (c) =>
        `${c.name}: read ${String(c.read)} of ${String(c.rows.read)}, written ${String(c.written)} of ${String(c.rows.written)}${formatShares(c.shares)}${formatWoke(c.woke)}`,
    );
}

/**
 * Each action whose ceiling is above the design's figure, with what it cost: the gap still to
 * close, listed every run so it shrinks visibly. Not a failure: its own ceiling is what holds it.
 */
export function actionsAboveDesign(costs: readonly ActionCost[]): string[] {
  return costs.flatMap(({ name, read, written, design, shares }) =>
    design === undefined
      ? []
      : [
          `${name}: ${String(read)} R ${String(written)} W, where the design says ${String(design.read)} R ${String(design.written)} W${formatShares(shares)}`,
        ],
  );
}

/**
 * A use's rows outside its parts: an alarm's outside the messages it ran, its fixed cost, and any use's
 * outside what is counted by itself wherever it happens (auth's ledger-sql.ts booksOf).
 */
export function ownRows(u: Use): Rows {
  const parts = Object.values(u.parts);
  return {
    read: u.read - sum(parts.map((p) => p.read)),
    written: u.written - sum(parts.map((p) => p.written)),
    statements: u.statements - sum(parts.map((p) => p.statements)),
  };
}

/**
 * Ceilings to declare for what `uses` reached, from the most each did: the measured most past its
 * floor, and a quarter again with a few rows (reads ten, writes two) for what varies; a use that
 * wrote nothing gets 0 written. What
 * ROWS_CEILINGS=1 prints; whoever declares one decides it, this only measures.
 */
export function suggestCeilings(uses: readonly Use[]): string[] {
  const most = new Map<string, Rows>();
  const take = (key: string, r: Rows): void => {
    const m = most.get(key);
    most.set(key, {
      read: Math.max(m?.read ?? 0, r.read),
      written: Math.max(m?.written ?? 0, r.written),
      statements: 0,
    });
  };
  for (const u of uses) {
    const own = OBJECT_ROWS[u.class];
    const floor = u.kind === "fetch" ? own?.request : undefined;
    const r = ownRows(u);
    take(useKey(u), {
      read: Math.max(0, r.read - (floor?.read ?? 0)),
      written: Math.max(0, r.written - (floor?.written ?? 0)),
      statements: 0,
    });
    for (const [label, p] of Object.entries(u.parts))
      take(`${u.class} ${label}`, {
        read: Math.ceil(p.read / p.runs),
        written: Math.ceil(p.written / p.runs),
        statements: 0,
      });
  }
  // What writes nothing today declares none (rule 3: nothing writes when nothing changed).
  const up = (n: number, slack: number, to: number): number =>
    n === 0 && slack < 10 ? 0 : Math.ceil((n * 1.25 + slack) / to) * to;
  return [...most]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([k, r]) =>
        `${k}: rows: { read: ${String(up(r.read, 10, 10))}, written: ${String(up(r.written, 2, 1))} } (most ${String(r.read)} R, ${String(r.written)} W past its floor)`,
    );
}

/**
 * What each batch cost by how many items it brought (lib countItems), a line each, past its class's
 * floor: the figures a ceiling's fixed part and `each` are read from.
 */
export function batchCosts(uses: readonly Use[]): string[] {
  const most = new Map<string, RowCeiling>();
  const take = (key: string, items: number, r: RowCeiling): void => {
    const k = `${key}, ${String(items)} item(s)`;
    const m = most.get(k);
    most.set(k, {
      read: Math.max(m?.read ?? 0, r.read),
      written: Math.max(m?.written ?? 0, r.written),
    });
  };
  for (const u of uses) {
    const floor =
      u.kind === "fetch" ? (OBJECT_ROWS[u.class]?.request ?? NONE) : NONE;
    if (u.items > 0)
      take(useKey(u), u.items, {
        read: Math.max(0, u.read - floor.read),
        written: Math.max(0, u.written - floor.written),
      });
    for (const [label, p] of Object.entries(u.parts))
      if (p.items > 0 && p.runs === 1) take(`${u.class} ${label}`, p.items, p);
  }
  return [...most]
    .sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))
    .map(([k, r]) => `${k}: ${String(r.read)} R ${String(r.written)} W`);
}

/** Each attribute a `rows` span carries, as a column of its own (the collector keeps them as JSON). */
const ATTRIBUTES = [
  "class",
  "kind",
  "object",
  "method",
  "path",
  "read",
  "written",
  "statements",
  "fts",
  "parts",
  "top",
  "plans",
  "first",
  "migrated",
  "items",
  "waiting",
  "queued",
] as const;

/** The most spans readRows reads at once, well under the trace query's 10,000. */
const PAGE = 5_000;

const SQL = `
SELECT start_ms AS start, trace_id AS trace, ${ATTRIBUTES.map((a) => `json_extract(attributes, '$."rows.${a}"') AS "${a}"`).join(", ")}
FROM spans WHERE name = 'rows' AND start_ms >= ? ORDER BY start_ms LIMIT ${String(PAGE)}`;

/**
 * Every `rows` span on the counting serve at `base` from `since` (trace ms) on, in order, read PAGE at
 * a time: the trace query answers at most 10,000 (Miniflare's collector MAX_QUERY_ROWS) and says
 * nothing when it stops there, so one answer for a whole suite would leave uses out unmeasured.
 */
export async function readRows(base: string, since = 0): Promise<Use[]> {
  const uses: Use[] = [];
  for (let from = since; ;) {
    const page = await readPage(base, from);
    if (page.length < PAGE) return [...uses, ...page];
    // A full page may end partway through its last millisecond: keep what's before it, and read that
    // millisecond again from the start of the next page.
    const last = page[page.length - 1]?.start ?? from;
    const before = page.filter((u) => u.start < last);
    if (before.length === 0)
      throw new Error(
        `the serve's trace has ${String(PAGE)} or more rows spans in the one millisecond ${String(last)}: they can't be read in pages`,
      );
    uses.push(...before);
    from = last;
  }
}

/** Each Workers Queue send and batch from `since` on: a batch's root span is `queue`, in a trace of its own. */
const QUEUE_SQL = `
SELECT name, trace_id AS trace FROM spans
WHERE name IN ('queue', 'queue_send') AND start_ms >= ? ORDER BY start_ms, name DESC LIMIT ${String(PAGE)}`;

/**
 * The trace each batch's message was sent in, by the batch's own. The collector keeps no message's id
 * and no queue's name, so it's the nearest send before the batch, which starts a few ms after it on a
 * local serve: two sends within those few ms may be taken for each other.
 */
export function batchSenders(
  spans: readonly { readonly name: string; readonly trace: string }[],
): Map<string, string | null> {
  const senders = new Map<string, string | null>();
  let sent: string | null = null;
  for (const s of spans)
    if (s.name === "queue_send") sent = s.trace;
    else senders.set(s.trace, sent);
  return senders;
}

/** readRows for an action's window, with what sent each queue's batch (Use.sentBy), for causedUses. */
export async function readWindow(base: string, since: number): Promise<Use[]> {
  const uses = await readRows(base, since);
  const res = await fetch(base + COUNT_QUERY, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sql: QUEUE_SQL, params: [since] }),
  });
  const body: unknown = await res.json();
  const rows = field(field(body, "result"), "rows");
  if (!Array.isArray(rows) || rows.length >= PAGE)
    throw new Error(
      `the serve's trace answered ${String(res.status)} for a window's queues: ${JSON.stringify(body).slice(0, 300)}`,
    );
  const senders = batchSenders(
    rows.map((row: unknown) => {
      const cells: readonly unknown[] = Array.isArray(row) ? row : [];
      return { name: String(cells[0]), trace: String(cells[1]) };
    }),
  );
  return uses.map((u) => ({ ...u, sentBy: senders.get(u.trace ?? "") }));
}

/**
 * A `rows` span as a use, from its attributes by their names less `rows.` (and the trace's `start` and
 * `trace`): the collector's columns, or what a Workers-pool suite printed (rows-from-units.ts).
 */
export function useOf(cell: (name: string) => unknown): Use {
  const str = (k: string): string | undefined => {
    const v = cell(k);
    return typeof v === "string" ? v : undefined;
  };
  const num = (k: string): number => {
    const v = cell(k);
    return typeof v === "number" ? v : v === true ? 1 : 0;
  };
  const parts = str("parts");
  const queued = str("queued");
  return {
    class: str("class") ?? "?",
    kind: str("kind") ?? "?",
    object: str("object") ?? "",
    method: str("method"),
    path: str("path"),
    read: num("read"),
    written: num("written"),
    statements: num("statements"),
    fts: num("fts"),
    parts: parts === undefined ? {} : partsOf(JSON.parse(parts)),
    top: topOf(str("top")),
    plans: plansOf(str("plans")),
    first: num("first") === 1,
    migrated: num("migrated") === 1,
    items: num("items"),
    waiting: waitingOf(str("waiting")),
    trace: str("trace"),
    queued: queued === undefined ? [] : hashesOf(JSON.parse(queued)),
    start: Number(cell("start") ?? 0),
  };
}

/** One page of readRows: at most PAGE spans from `since` (trace ms) on, in order of start. */
async function readPage(base: string, since: number): Promise<Use[]> {
  const res = await fetch(base + COUNT_QUERY, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sql: SQL, params: [since] }),
  });
  const body: unknown = await res.json();
  const result: unknown = field(body, "result");
  const columns = field(result, "columns");
  const rows = field(result, "rows");
  if (!Array.isArray(columns) || !Array.isArray(rows))
    throw new Error(
      `the serve's trace answered ${String(res.status)}: ${JSON.stringify(body).slice(0, 300)} (is it a counting serve, GITHOST_COUNT_SUBREQUESTS=1?)`,
    );
  const at = (name: string): number => columns.indexOf(name);
  const uses: Use[] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    uses.push(useOf((k) => row[at(k)] as unknown));
  }
  return uses;
}

/**
 * Uses over their declared ceilings in a system suite, the rows round among them, each with the most a
 * suite measured and a fifth, until its owner fixes the use or raises its ceiling with the case: a list
 * that only shrinks. A listed use past even that still fails.
 */
const OVER = join(import.meta.dirname, "rows-over.json");

function readOver(): Readonly<Record<string, RowCeiling>> {
  const v: unknown = JSON.parse(readFileSync(OVER, "utf8"));
  const over: unknown =
    typeof v === "object" && v !== null ? Reflect.get(v, "over") : undefined;
  return typeof over === "object" && over !== null
    ? (over as Record<string, RowCeiling>)
    : {};
}

/**
 * What a system suite's serve did, held to its ceilings as the rows suite's is (findCeilings): the
 * lines of each use over its ceiling (or rows-over.json's figure) or in no route table; none when
 * every use is within. A route with no ceiling is left to its package's unit tests and
 * rows-undeclared.json; with ROWS_CEILINGS=1 the suite logs what it would declare.
 */
export async function holdSuiteRows(base: string): Promise<string[]> {
  const uses = await readRows(base);
  if (process.env.ROWS_CEILINGS === "1") {
    const awake = uses.filter((u) => !u.first && !u.migrated);
    console.log(
      `ceilings from this suite:\n${suggestCeilings(awake).join("\n")}\nbatches, past their floor:\n${batchCosts(awake).join("\n")}`,
    );
  }
  return suiteFindings(uses, readOver()).map(formatFinding);
}

/** holdSuiteRows' judgment of `uses`, with rows-over.json's `listed`: what a suite fails on. */
export function suiteFindings(
  uses: readonly Use[],
  listed: Readonly<Record<string, RowCeiling>>,
): Finding[] {
  return findCeilings(uses).filter(
    (f) =>
      f.kind !== "undeclared" && f.kind !== "grows" && !withinListed(f, listed),
  );
}

/** The trace's latest time, ms: a mark to read only what follows it (readRows's `since`). */
export async function traceNow(base: string): Promise<number> {
  const res = await fetch(base + COUNT_QUERY, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sql: "SELECT max(start_ms) AS t FROM spans" }),
  });
  const rows = field(field(await res.json(), "result"), "rows");
  const t: unknown =
    Array.isArray(rows) && Array.isArray(rows[0]) ? rows[0][0] : 0;
  return typeof t === "number" ? t + 1 : 0;
}

/** Uses summed under one key. */
export interface Summary {
  readonly key: string;
  readonly uses: number;
  readonly read: { readonly total: number; readonly max: number };
  readonly written: { readonly total: number; readonly max: number };
}

/**
 * Uses summed by key (route, alarm, RPC), and each queued message kind as a key of its own
 * (`<class> message <type>`), its rows also inside its alarm's.
 */
export function summarize(uses: readonly Use[]): Summary[] {
  const by = new Map<
    string,
    { uses: number; read: number[]; written: number[] }
  >();
  const put = (key: string, r: Rows): void => {
    let s = by.get(key);
    if (s === undefined) {
      s = { uses: 0, read: [], written: [] };
      by.set(key, s);
    }
    s.uses++;
    s.read.push(r.read);
    s.written.push(r.written);
  };
  for (const u of uses) {
    put(useKey(u), u);
    for (const [label, p] of Object.entries(u.parts))
      for (let i = 0; i < p.runs; i++)
        put(`${u.class} ${label}`, {
          read: p.read / p.runs,
          written: p.written / p.runs,
          statements: p.statements / p.runs,
        });
  }
  return [...by]
    .map(([key, s]) => ({
      key,
      uses: s.uses,
      read: { total: sum(s.read), max: Math.max(...s.read) },
      written: { total: sum(s.written), max: Math.max(...s.written) },
    }))
    .sort((a, b) =>
      b.written.total !== a.written.total
        ? b.written.total - a.written.total
        : b.read.total - a.read.total,
    );
}

/** A summary as a Markdown table: per use (mean and most) and in total. */
export function table(summaries: readonly Summary[]): string {
  const mean = (t: number, n: number): string => String(Math.round(t / n));
  return [
    "| Use | Uses | Read, mean | Read, most | Written, mean | Written, most |",
    "|---|--:|--:|--:|--:|--:|",
    ...summaries.map(
      (s) =>
        `| ${s.key} | ${String(s.uses)} | ${mean(s.read.total, s.uses)} | ${String(s.read.max)} | ${mean(s.written.total, s.uses)} | ${String(s.written.max)} |`,
    ),
  ].join("\n");
}

const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);

function partsOf(v: unknown): Record<string, Part> {
  const out: Record<string, Part> = {};
  if (typeof v !== "object" || v === null) return out;
  for (const [k, r] of Object.entries(v)) {
    const n = (f: string): number => {
      const x = field(r, f);
      return typeof x === "number" ? x : 0;
    };
    const c = field(r, "ceiling");
    out[k] = {
      read: n("read"),
      written: n("written"),
      statements: n("statements"),
      runs: Math.max(1, n("runs")),
      items: n("items"),
      ceiling:
        typeof c === "object" && c !== null ? (c as RowCeiling) : undefined,
      ran: hashesOf(field(r, "ran")),
      queued: hashesOf(field(r, "queued")),
    };
  }
  return out;
}

function hashesOf(v: unknown): string[] {
  return Array.isArray(v)
    ? v.filter((h): h is string => typeof h === "string")
    : [];
}

function plansOf(text: string | undefined): Plan[] {
  if (text === undefined) return [];
  const v: unknown = JSON.parse(text);
  if (!Array.isArray(v)) return [];
  return v.flatMap((p: unknown) => {
    const sql = field(p, "sql");
    const kinds = field(p, "kinds");
    return typeof sql === "string" && Array.isArray(kinds)
      ? [
          {
            sql,
            kinds: kinds.filter((k): k is string => typeof k === "string"),
          },
        ]
      : [];
  });
}

function topOf(text: string | undefined): Statement[] {
  if (text === undefined) return [];
  const v: unknown = JSON.parse(text);
  if (!Array.isArray(v)) return [];
  return v.map((t: unknown) => {
    const n = (f: string): number => {
      const x = field(t, f);
      return typeof x === "number" ? x : 0;
    };
    const sql = field(t, "sql");
    const part = field(t, "part");
    return {
      sql: typeof sql === "string" ? sql : "",
      ...(typeof part === "string" ? { part } : {}),
      read: n("read"),
      written: n("written"),
      statements: n("statements"),
      fts: n("fts"),
    };
  });
}

/**
 * Where two runs of a use differ: each statement's rows per use in `after` less in `before`, the
 * largest first (`most` at most). What a growth failure names, so its cause is in the message.
 */
export function topGrowth(
  before: readonly Use[],
  after: readonly Use[],
  key: string,
  most = 3,
): Statement[] {
  const per = (uses: readonly Use[]): Map<string, Statement> => {
    // A use's statements, or a queued message's: those its alarms ran for it, over its runs.
    const of = uses.flatMap((u) => {
      if (useKey(u) === key) return [{ top: u.top, runs: 1 }];
      return Object.entries(u.parts)
        .filter(([label]) => `${u.class} ${label}` === key)
        .map(([label, p]) => ({
          top: u.top.filter((t) => t.part === label),
          runs: p.runs,
        }));
    });
    const runs = sum(of.map((u) => u.runs));
    const m = new Map<string, Statement>();
    for (const u of of)
      for (const t of u.top) {
        const name = statementName(t);
        const had = m.get(name) ?? { read: 0, written: 0, statements: 0 };
        m.set(name, {
          sql: t.sql,
          ...(t.part === undefined ? {} : { part: t.part }),
          read: had.read + t.read / runs,
          written: had.written + t.written / runs,
          statements: had.statements + t.statements / runs,
        });
      }
    return m;
  };
  const b = per(before);
  const none: Rows = { read: 0, written: 0, statements: 0 };
  return [...per(after)]
    .map(([name, n]): Statement => {
      const was = b.get(name) ?? none;
      return {
        sql: n.sql,
        ...(n.part === undefined ? {} : { part: n.part }),
        read: Math.round(n.read - was.read),
        written: Math.round(n.written - was.written),
        statements: Math.round(n.statements - was.statements),
      };
    })
    .filter((s) => s.read + s.written > 0)
    .sort((x, y) => y.read + y.written - (x.read + x.written))
    .slice(0, most);
}

/** What's at `keys` within `v`, or undefined where the way there isn't objects. */
export function field(v: unknown, ...keys: readonly string[]): unknown {
  let at = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

/**
 * How long no alarm may have run before a timed action starts and ends: past the shortest delay the
 * code queues its own work at (1.5 s), so the run before doesn't leak
 * into it, and long enough between the steps an action sets off (a push to a base computes each of
 * its open pull requests' merges, each with its Engine call) that none is left out of it.
 */
export const QUIET_MS = 2_000;

/** Wait for the serve at `base` to be quiet for QUIET_MS: an action whose work runs on past two minutes fails, rather than being measured cut short. */
export async function actionsQuiet(base: string): Promise<void> {
  if (!(await alarmsQuiet(base, QUIET_MS, 120_000)))
    throw new Error(
      `the serve's alarms ran on for two minutes without a ${String(QUIET_MS)} ms gap: an action's work would be measured cut short`,
    );
}

/**
 * How long actionsDrained waits for what's due within a minute, past which it measures anyway and says
 * what still waited: just past the code's 5 s retries, and short of the caches that last 10 s. Waiting
 * 15 or 75 s let them lapse, and a push read 567 to 625 rows where main's read 294.
 */
export const DRAIN_MS = 6_000;

/**
 * Wait for the serve at `base` to be quiet (actionsQuiet) with nothing in any object's queue due within
 * a minute: the meter marks a later one " (in over a minute)", and that one waits on. Before a timed
 * run, so the act before it (its warm-up, or the run before) isn't charged to it; after, so the
 * act's own short delays are counted to it. Quiet alone isn't enough: a budget's telling that couldn't
 * reach the budget above is sent again 5 s later, past QUIET_MS, and three of them once landed in a
 * window that caused two. Returns what still waited at DRAIN_MS, by object, for the suite to print.
 */
export async function actionsDrained(base: string): Promise<string[]> {
  const until = Date.now() + DRAIN_MS;
  for (;;) {
    await actionsQuiet(base);
    const soon: string[] = [];
    for (const [key, waiting] of await waitingBefore(
      base,
      await traceNow(base),
    ))
      for (const type of Object.keys(waiting))
        if (
          !type.endsWith(" (in over a minute)") &&
          !type.endsWith(" (retrying)")
        )
          soon.push(`${key}: ${type}`);
    if (soon.length === 0 || Date.now() > until) return soon;
    await new Promise((done) => setTimeout(done, 1_000));
  }
}

function waitingOf(text: string | undefined): Waiting | undefined {
  if (text === undefined) return undefined;
  const v: unknown = JSON.parse(text);
  if (typeof v !== "object" || v === null) return undefined;
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(v))
    if (typeof n === "number" && n > 0) out[k] = n;
  return out;
}

/** An object's key among the uses: its class and name (or id). */
const objectKey = (u: Pick<Use, "class" | "object">): string =>
  `${u.class} ${u.object}`;

/**
 * What waited in each object's actor queue before trace time `since`, as its last invocation before
 * then left it: the state an action's window starts from.
 */
export async function waitingBefore(
  base: string,
  since: number,
): Promise<Map<string, Waiting>> {
  const sql = `
SELECT cls, obj, waiting FROM (
  SELECT json_extract(attributes, '$."rows.class"') AS cls, json_extract(attributes, '$."rows.object"') AS obj,
    json_extract(attributes, '$."rows.waiting"') AS waiting,
    ROW_NUMBER() OVER (PARTITION BY json_extract(attributes, '$."rows.class"'), json_extract(attributes, '$."rows.object"') ORDER BY start_ms DESC) AS n
  FROM spans WHERE name = 'rows' AND start_ms < ? AND json_extract(attributes, '$."rows.waiting"') IS NOT NULL
) WHERE n = 1`;
  const res = await fetch(base + COUNT_QUERY, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sql, params: [since] }),
  });
  const body: unknown = await res.json();
  const result: unknown = field(body, "result");
  const columns = field(result, "columns");
  const rows = field(result, "rows");
  if (!Array.isArray(columns) || !Array.isArray(rows))
    throw new Error(
      `the serve's trace answered ${String(res.status)}: ${JSON.stringify(body).slice(0, 300)}`,
    );
  const at = (name: string): number => columns.indexOf(name);
  const out = new Map<string, Waiting>();
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const cls: unknown = row[at("cls")];
    const obj: unknown = row[at("obj")];
    const waiting: unknown = row[at("waiting")];
    const w = waitingOf(typeof waiting === "string" ? waiting : undefined);
    if (typeof cls === "string" && w !== undefined)
      out.set(
        objectKey({ class: cls, object: typeof obj === "string" ? obj : "" }),
        w,
      );
  }
  return out;
}

/**
 * What a window's `uses` left queued, by message type: for each object they ran in, what waited when
 * its last invocation of them ended, past what waited before them (`before`, waitingBefore). A message
 * queued before the window and still waiting is its own, not this window's; one that ran is gone.
 */
export function leftQueued(
  before: ReadonlyMap<string, Waiting>,
  uses: readonly Use[],
): Record<string, number> {
  const after = new Map<string, Waiting>();
  for (const u of [...uses].sort((a, b) => a.start - b.start))
    if (u.waiting !== undefined) after.set(objectKey(u), u.waiting);
  const left: Record<string, number> = {};
  for (const [key, now] of after) {
    const was = before.get(key) ?? {};
    for (const [type, n] of Object.entries(now)) {
      const more = n - (was[type] ?? 0);
      if (more > 0) left[type] = (left[type] ?? 0) + more;
    }
  }
  return left;
}

/** `left` as a line: each type with its count, sorted, or "nothing". */
export function formatLeft(left: Readonly<Record<string, number>>): string {
  const entries = Object.entries(left).sort(([a], [b]) => a.localeCompare(b));
  return entries.length === 0
    ? "nothing"
    : entries.map(([t, n]) => `${t} ×${String(n)}`).join(", ");
}

/**
 * What of a window's `uses` the action caused: every invocation in the traces its own requests began
 * (an action's request and every call it made share a trace; an alarm begins one of its own), and,
 * through the alarms, each queued message one of those asked to run, followed through what those
 * messages ask for in turn. An alarm that ran any such message is counted with the other objects its
 * trace reached; its messages that something else asked for are left out, and so is an alarm none of
 * whose messages the action asked for: background that happened to run in the window. A Workers Queue's
 * batch has a trace of its own too, and counts when what sent its message did. Errs high: a
 * message the action joined counts as its own, and a mixed alarm's calls elsewhere count whole. It can
 * err low in one way: a batch carries no name for its sender, so it's put to the nearest send before
 * it, and one put to the wrong send is left out of the action that caused it.
 */
export function causedUses(uses: readonly Use[]): Use[] {
  const alarmTraces = new Set(
    uses.filter((u) => u.kind === "alarm").map((u) => u.trace),
  );
  const own = (u: Use): boolean =>
    u.trace !== undefined &&
    u.sentBy === undefined &&
    !alarmTraces.has(u.trace);
  const batchTraces = new Set(
    uses.filter((u) => u.sentBy !== undefined).map((u) => u.trace),
  );
  const asked = new Set<string>();
  const ask = (hs: readonly string[] | undefined): void => {
    for (const h of hs ?? []) asked.add(h);
  };
  for (const u of uses)
    if (own(u)) {
      ask(u.queued);
      for (const p of Object.values(u.parts)) ask(p.queued);
    }
  // An alarm's message counts once the action asked for it; what it asks for counts in turn, so go
  // round until nothing more is found.
  const causedTraces = new Set<string | undefined>();
  const causedParts = new Map<Use, Set<string>>();
  for (let grew = true; grew;) {
    grew = false;
    for (const u of uses) {
      if (u.kind !== "alarm") continue;
      for (const [label, p] of Object.entries(u.parts)) {
        const mine = causedParts.get(u) ?? new Set<string>();
        if (mine.has(label) || !(p.ran ?? []).some((h) => asked.has(h)))
          continue;
        mine.add(label);
        causedParts.set(u, mine);
        causedTraces.add(u.trace);
        ask(p.queued);
        grew = true;
      }
    }
    for (const u of uses) {
      const by = u.sentBy ?? undefined;
      if (by === undefined || causedTraces.has(u.trace)) continue;
      // Sent by a request of the action's, whether or not it reached a metered object itself, or by
      // an alarm or another batch that counts.
      if (
        causedTraces.has(by) ||
        (!alarmTraces.has(by) && !batchTraces.has(by))
      ) {
        causedTraces.add(u.trace);
        grew = true;
      }
    }
    for (const u of uses)
      if (
        u.kind !== "alarm" &&
        causedTraces.has(u.trace) &&
        !own(u) &&
        (u.queued ?? []).some((h) => !asked.has(h))
      ) {
        ask(u.queued);
        for (const p of Object.values(u.parts)) ask(p.queued);
        grew = true;
      }
  }
  return uses.flatMap((u): Use[] => {
    if (own(u)) return [u];
    if (!causedTraces.has(u.trace)) return [];
    if (u.kind !== "alarm") return [u];
    const mine = causedParts.get(u);
    if (mine === undefined) return [];
    // The alarm with only the messages the action asked for, and its own share beside them.
    const parts = Object.fromEntries(
      Object.entries(u.parts).filter(([label]) => mine.has(label)),
    );
    const left = Object.entries(u.parts).filter(([label]) => !mine.has(label));
    return [
      {
        ...u,
        parts,
        read: u.read - sum(left.map(([, p]) => p.read)),
        written: u.written - sum(left.map(([, p]) => p.written)),
        statements: u.statements - sum(left.map(([, p]) => p.statements)),
      },
    ];
  });
}

/** The uses of `uses` that `caused` (causedUses) leaves out, whole, or an alarm's messages it didn't count. */
export function notCaused(uses: readonly Use[], caused: readonly Use[]): Use[] {
  const kept = new Map(
    caused.map((u) => [`${u.trace ?? ""} ${useKey(u)} ${String(u.start)}`, u]),
  );
  return uses.flatMap((u): Use[] => {
    const c = kept.get(`${u.trace ?? ""} ${useKey(u)} ${String(u.start)}`);
    if (c === undefined) return [u];
    const parts = Object.fromEntries(
      Object.entries(u.parts).filter(([label]) => !(label in c.parts)),
    );
    if (Object.keys(parts).length === 0) return [];
    // Only the left-out messages: the alarm's own share went with the action.
    const ps = Object.values(parts);
    return [
      {
        ...u,
        parts,
        read: sum(ps.map((p) => p.read)),
        written: sum(ps.map((p) => p.written)),
        statements: sum(ps.map((p) => p.statements)),
      },
    ];
  });
}

/**
 * An action's cost over several runs, each counted by cause: the most any run read and the most any
 * wrote (each its own run's), with the shares of the run that cost the most in all.
 */
export function mostOf(runs: readonly (readonly Share[])[]): {
  readonly read: number;
  readonly written: number;
  readonly shares: Share[];
} {
  const totals = runs.map((r) => ({
    read: sum(r.map((s) => s.read)),
    written: sum(r.map((s) => s.written)),
    shares: [...r],
  }));
  const top = totals.reduce<(typeof totals)[number] | undefined>(
    (a, b) =>
      a === undefined || b.read + b.written > a.read + a.written ? b : a,
    undefined,
  );
  return {
    read: Math.max(0, ...totals.map((t) => t.read)),
    written: Math.max(0, ...totals.map((t) => t.written)),
    shares: top?.shares ?? [],
  };
}
