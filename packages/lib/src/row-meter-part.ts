// The row meter's running count (row-meter.ts), apart from the runtime: what the actor queue needs to
// label a stretch of an invocation and say what it queued and ran, importable where `cloudflare:workers` isn't (Node's tests).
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
  /** The queued messages its runs ran, each as `messageHash` gives it: what links a message to what queued it. */
  readonly ran: string[];
  /** When each of those messages ran, in ms, and the most calls it may make: what the subrequest count holds it to. */
  readonly calls: MessageRun[];
  /** The messages its runs queued (joined ones too), as `messageHash` gives them. */
  readonly queued: string[];
}

/** One run of a queued message: from when to when, and the most calls it may make. */
export interface MessageRun {
  readonly from: number;
  to: number | null;
  readonly cost: number;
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
  /** The messages it queued outside its parts (joined ones too), as `messageHash` gives them. */
  readonly queued: string[];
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
function meterPart<T>(
  label: string,
  fn: () => T,
  ceiling?: RowCeiling,
  /** The queued message it runs, by its type and key (its payload's JSON), and the most calls it may make. */
  ran?: { readonly type: string; readonly key: string; readonly cost: number },
): T {
  const slot = store.getStore();
  if (slot === undefined) return fn();
  let part = slot.meter.parts.get(label);
  if (part === undefined) {
    part = {
      ...tally(),
      runs: 0,
      items: 0,
      ceiling,
      ran: [],
      calls: [],
      queued: [],
    };
    slot.meter.parts.set(label, part);
  }
  part.runs++;
  if (ran === undefined) return store.run({ meter: slot.meter, part }, fn);
  part.ran.push(messageHash(ran.type, ran.key));
  const run: MessageRun = { from: Date.now(), to: null, cost: ran.cost };
  part.calls.push(run);
  const result = store.run({ meter: slot.meter, part }, fn);
  if (result instanceof Promise)
    void result.then(
      () => (run.to = Date.now()),
      () => (run.to = Date.now()),
    );
  else run.to = Date.now();
  return result;
}

/**
 * A queued message's identity in the trace: its type and key (its payload's JSON), hashed short
 * (FNV-1a, 32 bits), so a span names what it queued and a part what it ran without carrying payloads.
 */
function messageHash(type: string, key: string): string {
  let h = 0x811c9dc5;
  const text = `${type}\n${key}`;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * Say that the running use asked for the message of `type` at `key` to run (queued it, or joined one
 * waiting): what it runs is then counted to what this use was counted to (tests/system/rows.ts follows
 * it). Nothing when no meter runs.
 */
function noteQueued(type: string, key: string): void {
  const slot = store.getStore();
  if (slot === undefined) return;
  const into = (slot.part ?? slot.meter).queued;
  const h = messageHash(type, key);
  if (!into.includes(h)) into.push(h);
}

/**
 * Say that the running use was given `n` items in a batch: its ceiling's `each` (route-table's
 * RowCeiling) allows for that many. Nothing when no meter runs.
 */
function countItems(n: number): void {
  const slot = store.getStore();
  if (slot !== undefined) (slot.part ?? slot.meter).items += n;
}

export { countItems, messageHash, meterPart, noteQueued };
