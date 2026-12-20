// The row meter's running count (row-meter.ts), apart from the runtime: what the actor queue needs to
// label a stretch of an invocation, importable where `cloudflare:workers` isn't (Node's tests).
import { AsyncLocalStorage } from "node:async_hooks";
import type { PlanKind } from "./query-plan.ts";
import type { RowCeiling } from "./route-table.ts";

/** Rows and statements, a whole invocation's or one part's. */
export interface Tally {
  read: number;
  /** Rows written, FTS5's shadow-table rows (`fts`) among them. */
  written: number;
  statements: number;
  /** Rows FTS5 wrote to its shadow tables, which no cursor counts: part of `written`. */
  fts: number;
}

/** A part's count: its rows, how many times it ran (messages of one type), and what it's held to. */
export interface Part extends Tally {
  runs: number;
  /** The batch items its runs counted (countItems). */
  items: number;
  readonly ceiling: RowCeiling | undefined;
}

/** One invocation's count while it runs. */
export interface Meter {
  /** Cursors still growing: summed when the invocation ends. */
  readonly cursors: {
    cursor: RowCounts;
    part: Tally | undefined;
    /** The statement's text, for the invocation's costliest (`rows.top`). */
    query: string;
  }[];
  /** Counts known at once (the key-value API, setAlarm), the invocation's own. */
  readonly direct: Tally;
  /** The same, by call (`storage.setAlarm`, `kv.put`, …), for `rows.top` beside the statements. */
  readonly calls: Map<string, Tally>;
  readonly parts: Map<string, Part>;
  /** The Durable Object class it runs in: whose schema a statement's plan is read against. */
  readonly className: string;
  /** Its statements whose plans sort, group or scan without an index (query-plan.ts), by text. */
  readonly plans: Map<string, readonly PlanKind[]>;
  /**
   * The tables whose writes reach a full-text index (an FTS5 table, or one a trigger copies into one),
   * read from the schema at the invocation's first write; undefined until then.
   */
  fed: ReadonlySet<string> | undefined;
  /** A statement writing one of `fed`, run and not yet settled: SQLite's total_changes() before it. */
  pending:
    | {
        readonly before: number;
        readonly part: Tally | undefined;
        readonly query: string;
        /** The SqlStorage it ran on, to read total_changes() from when it settles. */
        readonly sql: object;
      }
    | undefined;
  /** Rows FTS5 wrote for a statement, for `rows.top` beside the cursors' counts. */
  readonly hidden: {
    readonly part: Tally | undefined;
    readonly query: string;
    readonly rows: number;
  }[];
  /** Whether it's its object's first invocation since construction: it wakes it, and fills what it keeps. */
  readonly first: boolean;
  /** Whether it recorded a migration: once per object, whichever invocation runs it. */
  migrated: boolean;
  /** The batch items it counted outside its parts (countItems). */
  items: number;
}

/** What the store carries: the invocation's meter, and the part it's in. */
export interface Slot {
  readonly meter: Meter;
  readonly part: Part | undefined;
}

/** A cursor's counts, as SqlStorageCursor has them. */
export interface RowCounts {
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

/** The running invocation's meter, carried through its awaits. */
export const store = new AsyncLocalStorage<Slot>();

export const tally = (): Tally => ({
  read: 0,
  written: 0,
  statements: 0,
  fts: 0,
});

/**
 * Run `fn` with its rows also counted under `label`, within the running invocation's count, and held
 * to `ceiling` each time it runs (the reader compares the part's rows with ceiling × runs).
 */
function meterPart<T>(label: string, fn: () => T, ceiling?: RowCeiling): T {
  const slot = store.getStore();
  if (slot === undefined) return fn();
  let part = slot.meter.parts.get(label);
  if (part === undefined) {
    part = { ...tally(), runs: 0, items: 0, ceiling };
    slot.meter.parts.set(label, part);
  }
  part.runs++;
  return store.run({ meter: slot.meter, part }, fn);
}

/**
 * Say that the running use was given `n` items in a batch: its ceiling's `each` (route-table's
 * RowCeiling) allows for that many. Nothing when no meter runs.
 */
function countItems(n: number): void {
  const slot = store.getStore();
  if (slot !== undefined) (slot.part ?? slot.meter).items += n;
}

export { countItems, meterPart };
