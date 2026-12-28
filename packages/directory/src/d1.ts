// D1, read and written: queries built apart from running them
// (`Query<T>`, the owner's backend-d1 pattern), so a caller that needs several runs one batch,
// and a write is always one batch (`write`), never statements run one after another or under
// Promise.all.
//
// A request's reads go through one `Reads` per database: a session that any replica may answer,
// until the request writes or reads the primary, after which its reads start from that bookmark, so
// it sees what it just did. A replica may be behind what another request did a moment ago, with no
// limit on how far: a lookup by name or id that a replica answers with nothing asks the primary
// before saying so (`found`), and a read that decides something reads the primary (`primary`).
// There's no ambient state: a Worker makes a Reads per request and passes it down.
//
// Now and then D1 takes many seconds to answer one read while the same copy answers others at once
// (githost#1172), so a read somebody is waiting for is asked once more when it's late, and the first
// answer is taken (`inTime`). A write never is.

/**
 * The part of D1's binding this module uses (a D1Database satisfies it), so tests can run the
 * same queries on SQLite with no Workers runtime.
 */
export interface D1Like {
  withSession(constraintOrBookmark?: string): D1SessionLike;
}

export interface D1SessionLike {
  prepare(sql: string): D1StatementLike;
  batch(statements: D1StatementLike[]): Promise<D1ResultLike[]>;
  getBookmark(): string | null;
}

export interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike;
  all<T>(): Promise<{ results: T[]; meta?: D1Meta | undefined }>;
}

export interface D1ResultLike {
  results: unknown[];
  meta: D1Meta;
}

/** What D1 says of a result that this module reads. */
export interface D1Meta {
  size_after?: number | undefined;
  /** False when a replica answered; true when the primary did; undefined where nothing says (local). */
  served_by_primary?: boolean | undefined;
}

/** A statement whose `results` are `T` (rows). */
export interface Query<T> {
  readonly sql: string;
  readonly params: readonly unknown[];
  /** Type only. */
  readonly __rows?: T | undefined;
}

/** Each query's rows, in order. */
export type Rows<Q> = {
  [K in keyof Q]: Q[K] extends Query<infer T> ? T : never;
};

/** A request's reads of one database, and what it wrote there. */
export interface Reads {
  readonly db: D1Like;
  session: D1SessionLike | undefined;
  /** The newest bookmark of this request's writes and primary reads: its next session starts there. */
  wrote: string | undefined;
  /** How many write batches this request made (the read audit: no GET may write). */
  writes: number;
  /** How many more of its reads may be asked again when their answer is late (`inTime`). */
  again: number;
}

/** A unit of work's Reads of `db` that nobody is waiting for, such as an alarm's message: a late read is waited for. */
export function reads(db: D1Like): Reads {
  return { db, session: undefined, wrote: undefined, writes: 0, again: 0 };
}

/** A request's Reads of `db`: somebody is waiting, so a late read is asked again, ASKED_AGAIN times at most. */
export function requestReads(db: D1Like): Reads {
  return { ...reads(db), again: ASKED_AGAIN };
}

/**
 * A request's Reads of `db` that start on the primary and stay with it: for what must see every write
 * already made, by any request, such as a restore resolving the accounts its earlier steps made. Each
 * read costs what it does on a replica; it's only answered from further away.
 */
export function primaryReads(db: D1Like): Reads {
  return {
    db,
    session: db.withSession("first-primary"),
    wrote: undefined,
    writes: 0,
    again: 0,
  };
}

/** Bookmarks order as strings (D1's are fixed-width hex). */
const newer = (a: string | undefined, b: string): string =>
  a === undefined || b > a ? b : a;

/**
 * The primary answered `s`, which made bookmark `b`: the request's next read opens a session from
 * there, so it sees what it just wrote or read (a session kept from before would not).
 */
function sawPrimary(r: Reads, s: D1SessionLike): void {
  const b = s.getBookmark();
  if (b !== null) r.wrote = newer(r.wrote, b);
  r.session = undefined;
}

/** The session the request reads through: from its own write's bookmark, or any replica. */
function session(r: Reads): D1SessionLike {
  if (r.session === undefined)
    r.session = r.db.withSession(r.wrote ?? "first-unconstrained");
  return r.session;
}

/**
 * How long a read is waited for before it's asked again. Most answer within 0.3 s, so one this late is
 * one of the few that hang; asked again, 17 of 20 were answered within 1.4 s more (githost#1172).
 */
export const LATE_MS = 1_000;

/** What D1 answers a read with: a batch's results, or one statement's own. */
type Got = readonly D1ResultLike[] | { readonly meta?: D1Meta | undefined };

/** Which copy answered, where D1 says. */
function copyOf(got: Got): "primary" | "replica" | undefined {
  const meta = "length" in got ? got[0]?.meta : got.meta;
  const primary = meta?.served_by_primary;
  return primary === undefined ? undefined : primary ? "primary" : "replica";
}

/** What a read answered, and the session it was read through. */
interface Answer<T extends Got> {
  readonly got: T;
  readonly from: D1SessionLike;
}

/**
 * `ask`'s answer through `first`; and when that's late and the request may still ask again, the first
 * answer of two, the second through a session `again` opens. The one that loses is left to finish, and
 * its failure is nobody's. A read that fails before it's late fails as it did: D1 has already retried it.
 * For reads alone: a write asked twice could happen twice.
 */
async function inTime<T extends Got>(
  r: Reads,
  first: D1SessionLike,
  again: () => D1SessionLike,
  ask: (s: D1SessionLike) => Promise<T>,
): Promise<Answer<T>> {
  const through = async (s: D1SessionLike): Promise<Answer<T>> => ({
    got: await ask(s),
    from: s,
  });
  const asked = through(first);
  if (r.again <= 0) return asked;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => {
      resolve("late");
    }, LATE_MS);
  });
  try {
    const soon = await Promise.race([asked, late]);
    if (soon !== "late") return soon;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  // Another of the request's reads may have been late meanwhile, and taken the last try.
  if (r.again <= 0) return asked;
  r.again--;
  const since = Date.now();
  const second = through(again());
  try {
    const won = await Promise.any([asked, second]);
    // Workers Logs: whether asking again helps, and which copy was late or quick.
    console.log(
      JSON.stringify({
        d1: "asked again",
        answered: won.from === first ? "first" : "second",
        by: copyOf(won.got),
        afterMs: LATE_MS + Date.now() - since,
      }),
    );
    return won;
  } catch {
    // Both failed: the first's own error.
    return asked;
  }
}

/** Whether `s` has seen all that `other` has. */
function reaches(s: D1SessionLike, other: D1SessionLike): boolean {
  const seen = other.getBookmark();
  const b = s.getBookmark();
  return seen === null || (b !== null && b >= seen);
}

/** A read through the request's session, which becomes the one that answered. */
async function read<T extends Got>(
  r: Reads,
  ask: (s: D1SessionLike) => Promise<T>,
): Promise<T> {
  const first = session(r);
  const { got, from } = await inTime(
    r,
    first,
    // From what the first session has seen, so the request never reads further back than it has.
    () =>
      r.db.withSession(first.getBookmark() ?? r.wrote ?? "first-unconstrained"),
    ask,
  );
  // Unless a write or a primary read has moved the request on meanwhile, or another of its reads has seen
  // more through the first session than the second has.
  if (from !== first && r.session === first && reaches(from, first))
    r.session = from;
  return got;
}

const prepare = (s: D1SessionLike, q: Query<unknown>): D1StatementLike =>
  s.prepare(q.sql).bind(...q.params);

/** One query: its rows. One subrequest, and one more when it's asked again (ASKED_AGAIN). */
export async function query<R>(r: Reads, q: Query<R[]>): Promise<R[]> {
  return (await read(r, (s) => prepare(s, q).all<R>())).results;
}

/** Several queries in one batch: each one's rows, in order. One subrequest, and one more when it's asked again (ASKED_AGAIN). */
export async function batch<const Q extends readonly Query<unknown[]>[]>(
  r: Reads,
  qs: Q,
): Promise<Rows<Q>>;
export async function batch(
  r: Reads,
  qs: readonly Query<unknown[]>[],
): Promise<unknown> {
  if (qs.length === 0) return [];
  const out = await read(r, (s) => s.batch(qs.map((q) => prepare(s, q))));
  return out.map((x) => x.results);
}

/**
 * The subrequests `found` may add to a unit of work (a request, a queue message) for each database it
 * reads through it: one primary read, once per Reads, and a unit has one Reads per database. Each
 * Worker's declared bound adds it once for every database its units reach through `found` (today
 * the directory alone), so a database that gains a `found` raises the bound in the same change.
 */
export const FOUND_RETRIES = 1;

/** How many of a request's late reads of one database are asked again: a fixed number, so a slow D1 isn't asked much more. */
export const ASKED_AGAIN = 1;

/** The subrequests a request's Reads (`requestReads`) may add to its reads: both of the above. */
export const REQUEST_RETRIES = FOUND_RETRIES + ASKED_AGAIN;

/**
 * A lookup by name or id: `qs` in one batch, and when a replica answered it and `missing` says it
 * found less than it was asked for, the same batch again on the primary, since a replica may not
 * have what another request made a moment ago. One subrequest; two only when a replica answered with
 * less, at most once a Reads (FOUND_RETRIES). Where nothing says who answered (local development, tests), or the
 * primary did, its answer stands.
 */
export async function found<const Q extends readonly Query<unknown[]>[]>(
  r: Reads,
  qs: Q,
  missing: (rows: Rows<Q>) => boolean,
): Promise<Rows<Q>> {
  // A request that has written or read the primary reads from that bookmark already: its answer
  // stands. So a request asks the primary again at most once for each database it reads.
  const settled = r.wrote !== undefined;
  const { rows, replica } = await answered(r, qs);
  return replica && !settled && missing(rows) ? primary(r, qs) : rows;
}

/** batch, and whether a replica answered any of it. */
async function answered<const Q extends readonly Query<unknown[]>[]>(
  r: Reads,
  qs: Q,
): Promise<{ rows: Rows<Q>; replica: boolean }>;
async function answered(
  r: Reads,
  qs: readonly Query<unknown[]>[],
): Promise<{ rows: unknown; replica: boolean }> {
  if (qs.length === 0) return { rows: [], replica: false };
  const [only] = qs;
  if (qs.length === 1 && only !== undefined) {
    // One statement runs as itself, as `query` does, not as a batch of one.
    const one = await read(r, (s) => prepare(s, only).all());
    return {
      rows: [one.results],
      replica: one.meta?.served_by_primary === false,
    };
  }
  const out = await read(r, (s) => s.batch(qs.map((q) => prepare(s, q))));
  return {
    rows: out.map((x) => x.results),
    replica: out.some((x) => x.meta.served_by_primary === false),
  };
}

/**
 * A write's batch refused one of its own preconditions (`refuse`), so D1 rolled all of it back.
 * `upgrading`: D1's schema is older than this code's (the schema guard), answered 503.
 */
export class Refused extends Error {
  override name = "Refused";
  readonly reason: string;
  constructor(reason: string) {
    super("refused: " + reason);
    this.reason = reason;
  }
}

/** A write's insert met a `UNIQUE` (named `table.column`, or an index's columns), so nothing was written. */
export class Conflict extends Error {
  override name = "Conflict";
  readonly on: string;
  constructor(on: string) {
    super("conflict: " + on);
    this.on = on;
  }
}

/** The reasons `refusals`' named CHECKs know (migrations/directory/, the `refusals` table). */
export type Refusal = "upgrading" | "claimed" | "admission" | "stale";

/**
 * A precondition inside a write's batch: when `cond` (SQL) holds, insert `reason` into
 * `refusals`, whose named CHECK fails and rolls the whole batch back (D1 runs a batch as one
 * transaction), so the decision and the write it guards can't be split by another writer.
 */
export function refuse(
  reason: Refusal,
  cond: string,
  params: readonly unknown[] = [],
): Query<{ reason: string }[]> {
  // `cond` is SQL from a constant in code (never a value: those are bound in `params`).
  return {
    sql:
      "INSERT INTO refusals (reason) SELECT ? WHERE " +
      cond +
      " RETURNING reason",
    params: [reason, ...params],
  };
}

const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/**
 * Only a refusal or a UNIQUE becomes something a caller answers (architect: map only the specific
 * constraint to a name conflict); a trigger refuses by raising `refused_<reason>`; every other error stays the error it is.
 */
export function classify(e: unknown): unknown {
  const m = message(e);
  const r = /(?:CHECK constraint failed: |\b)refused_(\w+)/.exec(m);
  if (r?.[1] !== undefined) return new Refused(r[1]);
  // No d1_migrations at all: none of the database's migration files has run.
  if (/no such table: (d1_migrations|refusals)/i.test(m))
    return new Refused("upgrading");
  const u = /UNIQUE constraint failed: ([\w.]+(?:, [\w.]+)*)/.exec(m);
  if (u?.[1] !== undefined) return new Conflict(u[1]);
  return e;
}

/** What a write needs: the request's Reads (its bookmark is recorded there) and the migrations this code expects. */
export interface Writer {
  readonly reads: Reads;
  /** The migration files this code was written against: the schema guard looks for the last. */
  readonly expected: readonly string[];
}

/**
 * A write: `qs` as one batch on the primary (one subrequest, one transaction), behind the schema
 * guard: it refuses ("upgrading") when D1 hasn't recorded the last migration this code expects, so
 * code deployed ahead of a failed migration can't write into the wrong shape. Its bookmark goes
 * on the request's Reads. Throws Refused or Conflict as `classify` says.
 */
export async function write<const Q extends readonly Query<unknown[]>[]>(
  w: Writer,
  qs: Q,
): Promise<Rows<Q>>;
export async function write(
  w: Writer,
  qs: readonly Query<unknown[]>[],
): Promise<unknown> {
  const s = w.reads.db.withSession("first-primary");
  const guard = refuse(
    "upgrading",
    "NOT EXISTS (SELECT 1 FROM d1_migrations WHERE name = ?)",
    [w.expected.at(-1) ?? ""],
  );
  w.reads.writes++;
  try {
    const out = await s.batch([guard, ...qs].map((q) => prepare(s, q)));
    sawPrimary(w.reads, s);
    warnIfLarge(out.at(-1)?.meta.size_after);
    return out.slice(1).map((x) => x.results);
  } catch (e) {
    // Refused or conflicted on the primary: the next read starts afresh rather than from a kept session.
    w.reads.session = undefined;
    throw classify(e);
  }
}

/**
 * Reads a write decides from (an account an earlier request may just have made): on the primary,
 * whatever the request's session, so a replica's lag can't hide it. One subrequest, and one more, on the
 * primary too, when it's asked again (ASKED_AGAIN).
 */
export async function primary<const Q extends readonly Query<unknown[]>[]>(
  r: Reads,
  qs: Q,
): Promise<Rows<Q>>;
export async function primary(
  r: Reads,
  qs: readonly Query<unknown[]>[],
): Promise<unknown> {
  if (qs.length === 0) return [];
  const open = (): D1SessionLike => r.db.withSession("first-primary");
  const { got: out, from } = await inTime(r, open(), open, (s) =>
    s.batch(qs.map((q) => prepare(s, q))),
  );
  sawPrimary(r, from);
  return out.map((x) => x.results);
}

/**
 * The directory's split trigger: half of D1's 10 GB cap, so the split starts with room to run. Past
 * it, writes warn, at most once a day per isolate, from the size D1 reports with every result (no
 * extra call).
 */
export const D1_SPLIT_BYTES = 5 * 1024 ** 3;
const DAY_MS = 86_400_000;
let warnedAt = 0;

function warnIfLarge(bytes: number | undefined): void {
  if (bytes === undefined || bytes < D1_SPLIT_BYTES) return;
  const now = Date.now();
  if (now - warnedAt < DAY_MS) return;
  warnedAt = now;
  console.warn(
    "storage: the directory holds " +
      String(bytes) +
      " bytes (past " +
      String(D1_SPLIT_BYTES) +
      "): plan its split",
  );
}
