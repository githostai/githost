// What a use reads and writes in Durable Object SQL, counted from each statement's cursor as Cloudflare
// bills it (row-meter's count, without a counting serve). The tests' Domains share one isolate, so a
// use that calls another Domain counts that one's statements too: a count to hold under a route's
// declared `rows`, which it can only overstate.
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { runInDurableObject } from "cloudflare:test";
import { store, tally, type Meter } from "@githost/lib/row-meter-part";

/** What `act` cost in rows, read and written, on any Domain in the isolate. */
export interface RowsUsed {
  readonly read: number;
  readonly written: number;
}

interface Cursor {
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

/** Run `act`, which uses `stub` (any of its class), and count the rows its statements read and wrote. */
export function rowsOf(
  stub: DurableObjectStub,
  act: () => Promise<unknown>,
): Promise<RowsUsed> {
  return counted(stub, act, false);
}

/**
 * As rowsOf, but only `stub`'s own statements: what its route declares, without the rows of the
 * Domains it calls (another Tenant told of a change, a repository's keys).
 */
export function ownRowsOf(
  stub: DurableObjectStub,
  act: () => Promise<unknown>,
): Promise<RowsUsed> {
  return counted(stub, act, true);
}

async function counted(
  stub: DurableObjectStub,
  act: () => Promise<unknown>,
  own: boolean,
): Promise<RowsUsed> {
  const sql = await runInDurableObject(
    stub,
    (_i: unknown, state: DurableObjectState) => state.storage.sql as object,
  );
  return rowsIn(sql, act, own);
}

/**
 * As rowsOf, from inside an object whose storage is `sql`: the rows `act`'s statements read and
 * wrote, on any Domain in the isolate, or (`own`) on `sql` alone.
 */
export async function rowsIn(
  sql: object,
  act: () => Promise<unknown>,
  own = false,
): Promise<RowsUsed> {
  // One of its own, left by a test that counted another way, would run its statements past this count.
  if (Object.hasOwn(sql, "exec"))
    throw new Error(
      "this SqlStorage has an exec of its own: take it off first",
    );
  const proto = Object.getPrototypeOf(sql) as object;
  const exec: unknown = Reflect.get(proto, "exec");
  if (typeof exec !== "function") throw new Error("no SqlStorage.exec");
  const cursors: Cursor[] = [];
  Reflect.set(proto, "exec", function (this: object, ...args: unknown[]) {
    const cursor = Reflect.apply(exec, this, args) as Cursor;
    if (!own || this === sql) cursors.push(cursor);
    return cursor;
  });
  try {
    await act();
  } finally {
    Reflect.set(proto, "exec", exec);
  }
  // Each cursor's counts grow as it's read, so they're summed once the use is done.
  return {
    read: cursors.reduce((s, c) => s + c.rowsRead, 0),
    written: cursors.reduce((s, c) => s + c.rowsWritten, 0),
  };
}

/** The batch items `act` counted (countItems), as the row meter would hold its rows to. */
export async function itemsOf(act: () => Promise<unknown>): Promise<number> {
  const meter: Meter = {
    cursors: [],
    direct: tally(),
    calls: new Map(),
    parts: new Map(),
    className: "",
    plans: new Map(),
    fed: undefined,
    pending: undefined,
    hidden: [],
    first: false,
    migrated: false,
    items: 0,
    queued: [],
  };
  await store.run({ meter, part: undefined }, act);
  return meter.items;
}

/** The rows `path` (as its table spells it) declares under `method` in `routes`. */
export function declared(
  routes: readonly {
    method: string;
    path: string;
    rows?: { read: number; written: number } | undefined;
  }[],
  method: string,
  path: string,
): RowsUsed {
  const rows = routes.find((r) => r.method === method && r.path === path)?.rows;
  if (rows === undefined) throw new Error(`${method} ${path} declares no rows`);
  return rows;
}

/** One use measured: the route it took (`METHOD path`, as its table spells it), the batch items its handler counts, and what it cost. */
export interface Use extends RowsUsed {
  readonly route: string;
  readonly items: number;
  readonly status: number;
}

interface Declaring {
  readonly method: string;
  readonly path: string;
  readonly rows?:
    | {
        readonly read: number;
        readonly written: number;
        readonly each?:
          | {
              readonly read: number;
              readonly written: number;
              readonly most: number;
            }
          | undefined;
      }
    | undefined;
}

/**
 * What's wrong with the same uses measured at two sizes, `small` and `large` by name: an answer that
 * isn't a success, a route that declares no rows, a use over its route's rows past the class's
 * `floor` (with each item's, for the items it counted), or a use that grew between the sizes by more
 * than its items account for, beyond 2 rows of slack, or by `capped`'s rows for a use whose route
 * declares, as a fixed figure, what it costs at a stored cap.
 */
export function overDeclared(
  routes: readonly Declaring[],
  floor: RowsUsed,
  small: ReadonlyMap<string, Use>,
  large: ReadonlyMap<string, Use>,
  capped: Readonly<Record<string, RowsUsed>> = {},
): string[] {
  const problems: string[] = [];
  for (const [name, s] of small) {
    const l = large.get(name);
    if (l === undefined || s.status >= 300 || l.status >= 300) {
      problems.push(
        `${name}: answered ${String(s.status)} and ${String(l?.status)}`,
      );
      continue;
    }
    const [method = "", path = ""] = s.route.split(" ");
    const rows = routes.find(
      (r) => r.method === method && r.path === path,
    )?.rows;
    if (rows === undefined) {
      problems.push(`${name}: ${s.route} declares no rows`);
      continue;
    }
    const each = rows.each ?? { read: 0, written: 0, most: 0 };
    for (const u of [s, l])
      if (
        u.items > each.most ||
        u.read > rows.read + floor.read + each.read * u.items ||
        u.written > rows.written + floor.written + each.written * u.items
      )
        problems.push(
          `${name}: ${String(u.read)}/${String(u.written)} for ${String(u.items)} items, over ${String(rows.read)}/${String(rows.written)}, ${String(each.read)}/${String(each.written)} each, and the floor`,
        );
    const more = l.items - s.items;
    const cap = capped[name] ?? { read: 0, written: 0 };
    if (
      l.read - s.read > each.read * more + cap.read + 2 ||
      l.written - s.written > each.written * more + cap.written + 2
    )
      problems.push(
        `${name}: ${String(s.read)}/${String(s.written)} for ${String(s.items)} items beside a few, ${String(l.read)}/${String(l.written)} for ${String(l.items)} beside many`,
      );
  }
  return problems;
}
