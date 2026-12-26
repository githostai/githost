// The refs aspect's tables. `applyCommands` is the compare-and-swap: call it inside the
// transactionSync that also lists the pack (or writes the merge), so a ref never names an object the
// repository doesn't hold. All-or-nothing, as git's atomic push: one stale `old` refuses every
// command, and nothing moves.
import { pastCounting } from "@githost/lib/page-skip";
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0018 from "../../migrations/refs/0018-tables.sql";
import migration0019 from "../../migrations/refs/0019-roots-log.sql";
import migration0020 from "../../migrations/refs/0020-one-target-index.sql";
import migration0021 from "../../migrations/refs/0021-title.sql";
import migration0022 from "../../migrations/refs/0022-saves-arent-pushes.sql";
import type { Migration } from "@githost/lib/migrate";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import type * as Repo from "../repo/repo.ts";
import type * as Refs from "./refs.ts";
import { ENDED, ENDED_END, isEnded, ZERO_OID } from "./refs.ts";

const refsMigrations: readonly Migration[] = [
  { aspect: "refs", version: 18, name: "tables", sql: migration0018 },
  { aspect: "refs", version: 19, name: "roots-log", sql: migration0019 },
  { aspect: "refs", version: 20, name: "one-target-index", sql: migration0020 },
  { aspect: "refs", version: 21, name: "title", sql: migration0021 },
  {
    aspect: "refs",
    version: 22,
    name: "saves-arent-pushes",
    sql: migration0022,
  },
];

/** The merge queue's own branches: rebuilt as the queue moves, never anyone's work to restore. */
const QUEUE_REFS = "refs/heads/gh-readonly-queue/";

/** Whether an update keeps the tip it replaces: a deletion or a non-fast-forward, of a real tip. */
const keeps = (c: Refs.Command): boolean =>
  c.old !== ZERO_OID &&
  (c.new === ZERO_OID || c.forced !== false) &&
  !c.name.startsWith(QUEUE_REFS);

/**
 * Arm kept-tip expiry if it isn't armed: one refs/expire-kept, scheduled when the oldest kept tip
 * (this one, if none was kept) leaves the window. kept_expiry is the mark that it's queued.
 */
function armKeptExpiry(sql: SqlStorage, now: number): void {
  if (sql.exec("SELECT 1 FROM kept_expiry WHERE id = 1").toArray().length > 0)
    return;
  const due = now + RESTORE_WINDOW_MS;
  sql.exec("INSERT INTO kept_expiry (id, due) VALUES (1, ?)", due);
  QueueSql.enqueue(
    sql,
    { type: "refs/expire-kept" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
  );
}

type RefRow = {
  readonly name: string;
  readonly oid: string;
  readonly peeled: string | null;
};

// The refs a push is told of, kept in memory while the object is awake: git's push protocol has no way
// to ask for some of them, so every push is sent them all, and reads a row for each without this.
// applyCommands is the one writer (a restore puts a whole table in, and forgets the copy). A write
// never changes the copy. It names the ref it moved, which is read again by its key until the write's
// transaction has ended, so a copy never outlives a rollback: transactionSync runs whole before any
// microtask, and no ref is written in the async storage.transaction, whose awaits let them run.

interface KeptRefs {
  /** By name. Undefined: to be read. */
  refs: Map<string, RefRow> | undefined;
  /** The refs moved since they were last read, and whether that write's transaction has ended. */
  readonly moved: Map<string, boolean>;
}

/** Past this many refs none are kept, and each push reads them: some 2 MB of the object's 128. */
const KEPT_REFS_MAX = 10_000;
/** Past this many moved since the last read, they're all read again. */
const KEPT_MOVED_MAX = 100;

const keptRefs = new WeakMap<SqlStorage, KeptRefs>();

function keptRefsOf(sql: SqlStorage): KeptRefs {
  let kept = keptRefs.get(sql);
  if (kept === undefined) {
    kept = { refs: undefined, moved: new Map() };
    keptRefs.set(sql, kept);
  }
  return kept;
}

/** Forget `sql`'s copy: its table was put in whole, or its storage wiped. */
function forgetKeptRefs(sql: SqlStorage): void {
  keptRefs.delete(sql);
}

/** `name` was moved, made or deleted. */
function noteMoved(sql: SqlStorage, name: string): void {
  const kept = keptRefsOf(sql);
  const { moved } = kept;
  moved.set(name, false);
  if (moved.size > KEPT_MOVED_MAX) kept.refs = undefined;
  queueMicrotask(() => {
    // With no copy to bring up to date, a write that has ended needn't be remembered.
    if (kept.refs === undefined) moved.delete(name);
    else if (moved.has(name)) moved.set(name, true);
  });
}

const PUSHED_REFS =
  "SELECT name, oid, peeled FROM refs WHERE name NOT LIKE 'refs/reviews/%'";

/**
 * Every ref a push is told of, by name: all but review refs, the server's. Read whole once a wake, and
 * after that a row for each ref moved since. `hideSaved`: not saved work either, in a public repository,
 * where it's in hidden packs a push's check never reads: told of it, git would leave out what it holds.
 */
function selectForPush(
  sql: SqlStorage,
  hideSaved = false,
): readonly Refs.Val[] {
  const kept = keptRefsOf(sql);
  const { moved } = kept;
  let { refs } = kept;
  if (refs === undefined)
    refs = new Map(
      sql
        .exec<RefRow>(PUSHED_REFS + " ORDER BY name")
        .toArray()
        .map((r) => [r.name, r]),
    );
  else if (moved.size > 0) {
    for (const name of moved.keys()) {
      const row = sql
        .exec<RefRow>(PUSHED_REFS + " AND name = ?", name)
        .toArray()[0];
      if (row === undefined) refs.delete(name);
      else refs.set(name, row);
    }
    refs = new Map([...refs].sort(([a], [b]) => (a < b ? -1 : 1)));
  }
  kept.refs = refs.size <= KEPT_REFS_MAX ? refs : undefined;
  for (const [name, ended] of moved) if (ended) moved.delete(name);
  const all = [...refs.values()];
  return hideSaved ? all.filter((r) => !isEnded(r.name)) : all;
}

function selectRef(sql: SqlStorage, name: string): Refs.Val | undefined {
  return sql
    .exec<RefRow>("SELECT name, oid, peeled FROM refs WHERE name = ?", name)
    .toArray()[0];
}

/** Whether the repository has any ref yet: an empty one answers default_branch null (GitHub's). */
function hasRefs(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM refs LIMIT 1").toArray().length > 0;
}

/** Whether it has any branch: a repository of tags alone has none. One seek of the primary key. */
function hasBranches(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM refs WHERE name >= 'refs/heads/' AND name < 'refs/heads0' LIMIT 1",
      )
      .toArray().length > 0
  );
}

/**
 * The refs a list reads: all of them, or with `hideSaved` all but saved work (refs.ts isEnded). As two
 * ranges of the primary key, merged by name, so what's left out is stepped over and never read, however
 * much of it there is.
 */
const listed = (hideSaved: boolean | undefined): string =>
  hideSaved === true
    ? `(SELECT name, oid, peeled FROM refs WHERE name < '${ENDED}' UNION ALL ` +
      `SELECT name, oid, peeled FROM refs WHERE name >= '${ENDED_END}')`
    : "refs";

/** Whether any saved work is here now: one seek of the primary key. */
function hasSaved(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM refs WHERE name >= ? AND name < ? LIMIT 1",
        ENDED,
        ENDED_END,
      )
      .toArray().length > 0
  );
}

/**
 * Whether the packs may hold saved work: some is here now, or was and its kept tip still is. Two seeks.
 */
function mayHoldSaved(sql: SqlStorage): boolean {
  return (
    hasSaved(sql) ||
    sql
      .exec(
        "SELECT 1 FROM kept_tips WHERE ref >= ? AND ref < ? LIMIT 1",
        ENDED,
        ENDED_END,
      )
      .toArray().length > 0
  );
}

/** The highest code point: `prefix + TOP` bounds every name that starts with `prefix` (BINARY order). */
const TOP = "\u{10FFFF}";

/**
 * Refs under `prefix`, by name, after `after`, at most `limit`: one range of the primary key. The
 * range starts at the later of the two, as one bound: given both, SQLite seeks to the first and reads
 * every earlier page again (`+name` keeps the other from being a bound). Descending, it starts at the
 * earlier of `after` and the prefix's end, so an `after` past the prefix lists nothing outside it.
 */
function selectRefs(sql: SqlStorage, q: Refs.ListQuery): Refs.Val[] {
  if (q.descending === true)
    return sql
      .exec<RefRow>(
        `SELECT name, oid, peeled FROM ${listed(q.hideSaved)} WHERE name >= ?1 AND name < min(?2, ?3) ORDER BY name DESC LIMIT ?4 OFFSET ?5`,
        q.prefix,
        q.after === "" ? q.prefix + TOP : q.after,
        q.prefix + TOP,
        q.limit,
        q.skip ?? 0,
      )
      .toArray();
  return sql
    .exec<RefRow>(
      `SELECT name, oid, peeled FROM ${listed(q.hideSaved)} WHERE name >= max(?1, ?2) AND +name > ?2 AND name < ?3 ORDER BY name LIMIT ?4 OFFSET ?5`,
      q.prefix,
      q.after,
      q.prefix + TOP,
      q.limit,
      q.skip ?? 0,
    )
    .toArray();
}

/** The branches people and agents made, as ranges of names: all but an agent's saved work and the queue's own. */
const MADE_RANGES: readonly (readonly [from: string, to: string])[] = [
  ["refs/heads/", ENDED],
  // "0" follows "/": just past every name under the prefix.
  [ENDED.slice(0, -1) + "0", QUEUE_REFS],
  [QUEUE_REFS.slice(0, -1) + "0", "refs/heads0"],
];

/** Those branches by name, at most `limit`, reading no other: a range of the primary key for each. */
function selectMade(sql: SqlStorage, limit: number): Refs.Val[] {
  const found: Refs.Val[] = [];
  for (const [from, to] of MADE_RANGES)
    if (found.length < limit)
      found.push(
        ...sql.exec<RefRow>(
          "SELECT name, oid, peeled FROM refs WHERE name >= ? AND name < ? ORDER BY name LIMIT ?",
          from,
          to,
          limit - found.length,
        ),
      );
  return found;
}

/** How far back in the ref log selectRecent looks: the rows one picker's list may read. */
const RECENT_MOVES = 1000;

/**
 * Every ref under `prefix`, those moved in the last RECENT_MOVES log rows first, latest first, then by
 * name; undefined when there are more than `limit`. One seek of ref_log_ref for each.
 */
function selectFew(
  sql: SqlStorage,
  prefix: string,
  names: "ASC" | "DESC",
  limit: number,
  hideSaved: boolean,
): Refs.Val[] | undefined {
  const { n } = sql
    .exec<{ n: number }>(
      `SELECT count(*) AS n FROM (SELECT 1 FROM ${listed(hideSaved)} WHERE name >= ?1 AND name < ?2 LIMIT ?3)`,
      prefix,
      prefix + TOP,
      limit + 1,
    )
    .one();
  if (n > limit) return undefined;
  return sql
    .exec<RefRow & { at: number | null }>(
      `SELECT r.name, r.oid, r.peeled,
         (SELECT l.at FROM ref_log l WHERE l.ref = r.name AND l.seq > (SELECT max(seq) FROM ref_log) - ?1
          ORDER BY l.seq DESC LIMIT 1) AS at
       FROM ${listed(hideSaved)} r WHERE r.name >= ?2 AND r.name < ?3 ORDER BY r.name ${names}`,
      RECENT_MOVES,
      prefix,
      prefix + TOP,
    )
    .toArray()
    .sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
    .map(({ name, oid, peeled }) => ({ name, oid, peeled }));
}

/**
 * At most `limit` refs under `prefix` for a picker: `lead` (a full name) first, then those moved in
 * the last RECENT_MOVES log rows, latest first, then the rest by name. Refs that all fit are each
 * asked for their latest move, two rows a ref however often they're pushed to; with more than fit,
 * the log's rows are read, however many refs there are. Refs one push moved together share a time and go by name, tags
 * highest first, so an imported repository's newest versions lead.
 */
function selectRecent(
  sql: SqlStorage,
  prefix: string,
  lead: string,
  limit: number,
  hideSaved = false,
): Refs.Val[] {
  const names = prefix === "refs/tags/" ? "DESC" : "ASC";
  const all = selectFew(sql, prefix, names, limit, hideSaved);
  if (all !== undefined)
    return [
      ...all.filter((r) => r.name === lead),
      ...all.filter((r) => r.name !== lead),
    ];
  const moved = sql
    .exec<RefRow>(
      `SELECT r.name, r.oid, r.peeled
       FROM (SELECT ref, max(at) AS at FROM (SELECT ref, at FROM ref_log ORDER BY seq DESC LIMIT ?1)
             WHERE ref >= ?2 AND ref < ?3${hideSaved ? ` AND NOT (ref >= '${ENDED}' AND ref < '${ENDED_END}')` : ""} GROUP BY ref) m
       CROSS JOIN refs r ON r.name = m.ref
       ORDER BY m.at DESC, r.name ${names} LIMIT ?4`,
      RECENT_MOVES,
      prefix,
      prefix + TOP,
      limit,
    )
    .toArray();
  const first = lead.startsWith(prefix) ? selectRef(sql, lead) : undefined;
  const out = new Map<string, Refs.Val>();
  if (first !== undefined) out.set(first.name, first);
  for (const r of moved) if (out.size < limit) out.set(r.name, r);
  if (out.size < limit)
    for (const r of sql.exec<RefRow>(
      `SELECT name, oid, peeled FROM ${listed(hideSaved)} WHERE name >= ?1 AND name < ?2 ORDER BY name ${names} LIMIT ?3`,
      prefix,
      prefix + TOP,
      limit,
    ))
      if (out.size < limit) out.set(r.name, r);
  return [...out.values()];
}

/**
 * The refs under `prefix` whose name past it contains `needle`, ignoring ASCII case, by name: one
 * scan of the prefix's range, at most `limit`.
 */
function selectContaining(
  sql: SqlStorage,
  prefix: string,
  needle: string,
  limit: number,
  hideSaved = false,
): Refs.Val[] {
  return sql
    .exec<RefRow>(
      `SELECT name, oid, peeled FROM ${listed(hideSaved)} WHERE name >= ?1 AND name < ?2 AND instr(lower(substr(name, ?3)), lower(?4)) > 0 ORDER BY name LIMIT ?5`,
      prefix,
      prefix + TOP,
      prefix.length + 1,
      needle,
      limit,
    )
    .toArray();
}

/** selectContaining's page: the refs a list's `contains` keeps, from past `after`, in either order. */
function selectNamedLike(
  sql: SqlStorage,
  q: Refs.ListQuery & { readonly contains: string },
): Refs.Val[] {
  const down = q.descending === true;
  const end = q.prefix + TOP;
  return sql
    .exec<RefRow>(
      `SELECT name, oid, peeled FROM ${listed(q.hideSaved)} WHERE name >= ?1 AND name < ?2 AND name <> ?3 ` +
        "AND instr(lower(substr(name, ?4)), lower(?5)) > 0 " +
        `ORDER BY name ${down ? "DESC" : "ASC"} LIMIT ?6 OFFSET ?7`,
      !down && q.after > q.prefix ? q.after : q.prefix,
      down && q.after !== "" && q.after < end ? q.after : end,
      q.after,
      q.prefix.length + 1,
      q.contains,
      q.limit,
      q.skip ?? 0,
    )
    .toArray();
}

/** How many refs are under `prefix`, or of them those whose name past it contains `needle`. */
function countUnder(
  sql: SqlStorage,
  prefix: string,
  needle: string | undefined,
  hideSaved = false,
): number {
  return sql
    .exec<{ n: number }>(
      `SELECT count(*) AS n FROM ${listed(hideSaved)} WHERE name >= ?1 AND name < ?2 ` +
        "AND (?4 = '' OR instr(lower(substr(name, ?3)), lower(?4)) > 0)",
      prefix,
      prefix + TOP,
      prefix.length + 1,
      needle ?? "",
    )
    .one().n;
}

/** Which of `names` the repository has, by name: a seek each, however many refs there are. */
function selectNamed(sql: SqlStorage, names: readonly string[]): Refs.Val[] {
  return sql
    .exec<RefRow>(
      "SELECT name, oid, peeled FROM refs WHERE name IN (SELECT value FROM json_each(?)) ORDER BY name",
      JSON.stringify(names),
    )
    .toArray();
}

/** Every branch's full name and tip, by name: one range of the primary key, read as it's iterated. */
function iterateBranches(
  sql: SqlStorage,
  hideSaved = false,
): Iterable<{ readonly name: string; readonly oid: string }> {
  return sql.exec<{ name: string; oid: string }>(
    `SELECT name, oid FROM ${listed(hideSaved)} WHERE name >= ? AND name < ? ORDER BY name`,
    "refs/heads/",
    "refs/heads/" + TOP,
  );
}

/** The branches whose tip is `oid`, by name, at most `limit`: a seek each of refs_peeled and refs_oid. */
function branchesAt(sql: SqlStorage, oid: string, limit: number): string[] {
  return sql
    .exec<{ name: string }>(
      "SELECT name FROM refs WHERE (peeled = ?1 OR (peeled IS NULL AND oid = ?1)) AND name >= 'refs/heads/' " +
        "AND name < 'refs/heads0' ORDER BY name LIMIT ?2",
      oid,
      limit,
    )
    .toArray()
    .map((r) => r.name);
}

/** What the first `limit` refs by name point at (tags peeled): read in the names' order, so it stops there. */
function selectTips(sql: SqlStorage, limit: number): Repo.Oid[] {
  return sql
    .exec<{ oid: string }>(
      "SELECT COALESCE(peeled, oid) AS oid FROM refs ORDER BY name LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => r.oid);
}

/** The newest kept tips' commits (tags peeled), at most `limit`. */
function selectKeptOids(sql: SqlStorage, limit: number): Repo.Oid[] {
  return sql
    .exec<{ oid: string }>(
      "SELECT COALESCE(peeled, oid) AS oid FROM kept_tips ORDER BY seq DESC LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => r.oid);
}

type RefCountsRow = { readonly branches: number; readonly tags: number };

/** How many branches and tags: two ranges of the primary key. */
function countRefs(sql: SqlStorage, hideSaved = false): Refs.Counts {
  return sql
    .exec<RefCountsRow>(
      `SELECT (SELECT count(*) FROM ${listed(hideSaved)} WHERE name >= 'refs/heads/' AND name < ?) AS branches, ` +
        "(SELECT count(*) FROM refs WHERE name >= 'refs/tags/' AND name < ?) AS tags",
      "refs/heads/" + TOP,
      "refs/tags/" + TOP,
    )
    .one();
}

type RefFactsRow = {
  readonly refs: number;
  readonly lastPushRef: string | null;
  readonly lastPushAgent: number | null;
};

/**
 * What a listing shows of the refs: how many there are but review refs and saved work (refs.ts isEnded), and the
 * latest push to a branch or a tag, which a save isn't. One row the triggers keep (migration 0022).
 */
function selectFacts(sql: SqlStorage): RefFactsRow {
  return sql
    .exec<RefFactsRow>(
      "SELECT refs, last_push_ref AS lastPushRef, last_push_agent AS lastPushAgent FROM ref_facts WHERE one = 1",
    )
    .one();
}

/**
 * Whether `oid` has been the tip of a branch or a tag here, so a writer limited to some paths may
 * start at it: what's in it was checked against whoever put it there. `why` not, in a sentence. Two
 * seeks (ref_log_new, and refs_peeled with refs_oid).
 */
function wasTip(
  sql: SqlStorage,
  oid: string,
): { readonly ok: true } | { readonly ok: false; readonly why: string } {
  const found = sql
    .exec(
      "SELECT 1 FROM ref_log WHERE new = ?1 AND (ref GLOB 'refs/heads/*' OR ref GLOB 'refs/tags/*') " +
        "UNION ALL SELECT 1 FROM refs WHERE peeled = ?1 OR (peeled IS NULL AND oid = ?1) LIMIT 1",
      oid,
    )
    .toArray();
  return found.length > 0
    ? { ok: true }
    : {
        ok: false,
        why:
          "Commit " +
          oid.slice(0, 7) +
          " hasn't been the tip of a branch or a tag here, so nobody's access to what's in it was checked.",
      };
}

/**
 * Whether `ref` still contains `oid`, a tip it had: it's there, or has only been built on since. Not
 * once the ref was forced past it or deleted, which is how something pushed by mistake is taken back.
 * One seek of ref_log_replaced, then the ref's moves since, latest first, until the one to `oid`
 * (`+new`: by its own index, every branch at the same commit would be read).
 */
function stillContains(sql: SqlStorage, ref: string, oid: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM ref_log WHERE ref = ?2 AND +new = ?1 AND seq >= COALESCE(" +
          "(SELECT max(seq) FROM ref_log WHERE ref = ?2 AND replaced = 1), 0) ORDER BY seq DESC LIMIT 1",
        oid,
        ref,
      )
      .toArray().length > 0
  );
}

/**
 * Check every command against the refs as they stand, then apply and log each with its agent.
 * Returns one result per command. `atomic` (git's atomic push, and every write but a push): if any
 * is refused, none applies. Otherwise each that passes applies and each refusal is reported alone,
 * as git's non-atomic receive-pack does; either way in the caller's one transaction.
 */
function applyRefCommands(
  sql: SqlStorage,
  commands: readonly Refs.Command[],
  write: Refs.Write,
  now: number,
  atomic: boolean,
): Refs.Result[] {
  const refusals = new Map<string, string>();
  for (const c of commands) {
    const current = selectRef(sql, c.name)?.oid ?? ZERO_OID;
    if (current !== c.old) refusals.set(c.name, "stale info");
    else if (c.old === ZERO_OID && c.new === ZERO_OID)
      refusals.set(c.name, "nothing to do");
  }
  if (atomic && refusals.size > 0)
    return commands.map((c) => {
      const reason = refusals.get(c.name);
      return reason === undefined
        ? { name: c.name, ok: false, reason: "atomic push failed" }
        : { name: c.name, ok: false, reason };
    });
  const by = Acts.actorOf(write.act);
  const act =
    refusals.size < commands.length ? ActsSql.put(sql, write.act) : Acts.NOBODY;
  for (const c of commands) {
    if (refusals.has(c.name)) continue;
    const peeled = keeps(c) ? (selectRef(sql, c.name)?.peeled ?? null) : null;
    const held =
      write.addsToHead === true && c.old !== ZERO_OID
        ? ActsSql.put(
            sql,
            Acts.heldTo(
              write.act,
              selectPushAct(sql, c.name, c.old) ?? Acts.nobody,
            ),
          )
        : act;
    if (c.new === ZERO_OID) sql.exec("DELETE FROM refs WHERE name = ?", c.name);
    else
      sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET oid = excluded.oid, peeled = excluded.peeled",
        c.name,
        c.new,
        c.peeled ?? null,
      );
    noteMoved(sql, c.name);
    const { seq } = sql
      .exec<{ seq: number }>(
        "INSERT INTO ref_log (ref, old, new, agent_id, agent_owner_id, act, reason, session, at, replaced, title) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
        c.name,
        c.old,
        c.new,
        by?.accountId ?? null,
        by?.ownerId ?? null,
        held,
        c.reason ?? write.reason,
        write.session,
        now,
        keeps(c) ? 1 : 0,
        c.title ?? null,
      )
      .one();
    if (keeps(c)) {
      sql.exec(
        "INSERT INTO kept_tips (seq, ref, oid, peeled, at) VALUES (?, ?, ?, ?, ?)",
        seq,
        c.name,
        c.old,
        peeled,
        now,
      );
      armKeptExpiry(sql, now);
    }
  }
  return commands.map((c) => {
    const reason = refusals.get(c.name);
    return reason === undefined
      ? { name: c.name, ok: true }
      : { name: c.name, ok: false, reason };
  });
}

type RefLogRow = {
  readonly seq: number;
  readonly ref: string;
  readonly old: string;
  readonly new: string;
  readonly agentId: number | null;
  readonly agentOwnerId: number | null;
  readonly act: number;
  /** Written only by applyRefCommands, from a typed Write. */
  readonly reason: Repo.RefReason;
  readonly session: string | null;
  readonly at: number;
  /** 1 when the tip this update replaced is still kept. */
  readonly kept: number;
  /** 1 when it replaced its old tip, kept still or not. */
  readonly replaced: number;
  readonly title: string | null;
};

const LOG_COLUMNS =
  "l.seq AS seq, l.ref AS ref, l.old AS old, l.new AS new, l.agent_id AS agentId, " +
  "l.agent_owner_id AS agentOwnerId, l.act AS act, l.reason AS reason, l.session AS session, " +
  "l.at AS at, EXISTS (SELECT 1 FROM kept_tips k WHERE k.seq = l.seq) AS kept, l.replaced AS replaced, l.title AS title";
/** Branches and tags, as ranges on ref_log_ref's leading column (`0` follows `/`). */
const WORK_REFS =
  "((l.ref >= 'refs/heads/' AND l.ref < 'refs/heads0') OR (l.ref >= 'refs/tags/' AND l.ref < 'refs/tags0'))";

function fromRefLogRow(
  r: RefLogRow,
  acts: ReadonlyMap<Acts.Id, Acts.Val>,
): Repo.RefUpdate {
  const act = acts.get(r.act) ?? Acts.nobody;
  return {
    seq: r.seq,
    ref: r.ref,
    old: r.old,
    new: r.new,
    by:
      r.agentId === null
        ? null
        : { accountId: r.agentId, ownerId: r.agentOwnerId },
    kind: Acts.kindOf(act),
    reason: r.reason,
    session: r.session,
    chain: act.chain,
    at: r.at,
    kept: r.kept !== 0,
    replaced: r.replaced !== 0,
    ...(r.title === null ? {} : { title: r.title }),
    ...Acts.throughIn(act.credential),
  };
}

/**
 * A page of the ref log: oldest first after `after`, or newest first before `before`. Whether a tip is
 * still kept is a probe for each row shown, so a row skipped is one row read.
 */
function selectRefLog(sql: SqlStorage, q: Refs.LogQuery): Repo.RefUpdate[] {
  const before = "after" in q ? 0 : (q.before ?? Number.MAX_SAFE_INTEGER);
  const rows =
    "after" in q
      ? sql.exec<RefLogRow>(
          `SELECT ${LOG_COLUMNS} FROM ref_log l WHERE l.seq > ? ORDER BY l.seq LIMIT ? OFFSET ?`,
          q.after,
          q.limit,
          q.skip ?? 0,
        )
      : q.ref === undefined && q.work === true
        ? sql.exec<RefLogRow>(
            `SELECT ${LOG_COLUMNS} FROM ref_log l WHERE ${WORK_REFS} AND l.seq < ? ORDER BY l.seq DESC LIMIT ? OFFSET ?`,
            before,
            q.limit,
            q.skip ?? 0,
          )
        : q.ref === undefined
          ? sql.exec<RefLogRow>(
              `SELECT ${LOG_COLUMNS} FROM ref_log l WHERE l.seq < ? ORDER BY l.seq DESC LIMIT ? OFFSET ?`,
              before,
              q.limit,
              q.skip ?? 0,
            )
          : sql.exec<RefLogRow>(
              `SELECT ${LOG_COLUMNS} FROM ref_log l WHERE l.ref = ? AND l.seq < ? ORDER BY l.seq DESC LIMIT ? OFFSET ?`,
              q.ref,
              before,
              q.limit,
              q.skip ?? 0,
            );
  return withActs(sql, rows.toArray());
}

/**
 * The seq the log had reached by the moment `at`: that of its first update from then on, or the one after its
 * newest. A search by halves, a row each time (at most 54): updates are logged in the order they happen.
 */
function logSeqFrom(sql: SqlStorage, at: Repo.Millis): number {
  let low = 0;
  let high =
    (sql
      .exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM ref_log")
      .one().seq ?? 0) + 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const row = sql
      .exec<{ at: number }>(
        "SELECT at FROM ref_log WHERE seq >= ? ORDER BY seq LIMIT 1",
        middle,
      )
      .toArray()[0];
    if (row === undefined || row.at >= at) high = middle;
    else low = middle + 1;
  }
  return high;
}

function withActs(
  sql: SqlStorage,
  page: readonly RefLogRow[],
): Repo.RefUpdate[] {
  const acts = ActsSql.selectMany(
    sql,
    page.map((r) => r.act),
  );
  return page.map((r) => fromRefLogRow(r, acts));
}

/** A row's move (Refs.Move). */
const MOVE =
  "CASE WHEN trim(l.old, '0') = '' THEN 'branch_creation' WHEN trim(l.new, '0') = '' THEN 'branch_deletion' " +
  "WHEN l.reason = 'merge' THEN 'pr_merge' WHEN l.reason = 'queue' THEN 'merge_queue_merge' " +
  "WHEN l.replaced = 1 THEN 'force_push' ELSE 'push' END";

/** The most rows of the log a filtered page looks through. */
const LOG_WINDOW = 1000;

/**
 * A page of what one account did, of one kind of move, or since a time, newest first. No index holds
 * these, so it looks through LOG_WINDOW rows at most: a page can be short, and `next` goes on below the
 * last row looked at (null once the log, or the time, is through).
 */
function selectFilteredLog(
  sql: SqlStorage,
  q: Refs.FilteredLogQuery,
): { readonly items: Repo.RefUpdate[]; readonly next: number | null } {
  const window =
    "SELECT * FROM ref_log WHERE seq < ?1" +
    (q.ref === undefined ? "" : " AND ref = ?2") +
    " ORDER BY seq DESC LIMIT ?3";
  const before = q.before ?? Number.MAX_SAFE_INTEGER;
  const rows = sql
    .exec<RefLogRow>(
      `SELECT ${LOG_COLUMNS} FROM (${window}) l WHERE (?4 IS NULL OR l.agent_id = ?4) ` +
        `AND (?5 IS NULL OR ${MOVE} = ?5) AND l.at >= ?6 ORDER BY l.seq DESC LIMIT ?7 OFFSET ?8`,
      before,
      q.ref ?? null,
      LOG_WINDOW,
      q.actorId ?? null,
      q.move ?? null,
      q.since ?? 0,
      q.limit,
      q.skip,
    )
    .toArray();
  const items = withActs(sql, rows);
  const last = rows.at(-1);
  if (rows.length === q.limit && last !== undefined)
    return { items, next: last.seq };
  const walked = sql
    .exec<{ n: number; low: number | null; at: number | null }>(
      `SELECT COUNT(*) AS n, MIN(seq) AS low, MIN(at) AS at FROM (${window})`,
      before,
      q.ref ?? null,
      LOG_WINDOW,
    )
    .one();
  const more = walked.n === LOG_WINDOW && (walked.at ?? 0) >= (q.since ?? 0);
  if (more && q.skip > 0) throw pastCounting();
  return { items, next: more ? walked.low : null };
}

/**
 * Which of `oids` a cover asked for at log seq `seq`, whose heads were `heads`, holds: an oid some
 * ref was set to at or before `seq` and moved only forward from, through `seq`, to one of `heads`
 * (exact, not hopeful). Forward means no update of that ref in between replaced its tip
 * (`replaced`: a deletion, or an update the engine didn't check was a fast-forward), so the oid is
 * an ancestor of the ref's tip at `seq`, which the cover holds. A merge queue ref never counts: its
 * rewrites aren't marked replaced. A missing log only finds fewer. A cover's packs since bottom on
 * the tips their pushes built on, older tips of its branches, not its heads (planStream's haves).
 * One statement: ref_log_new, then ref_log_ref and ref_log_replaced for each match.
 */
function selectHeldTips(
  sql: SqlStorage,
  oids: readonly string[],
  seq: number,
  heads: readonly string[],
): string[] {
  if (oids.length === 0 || heads.length === 0) return [];
  return sql
    .exec<{ oid: string }>(
      "SELECT DISTINCT l.new AS oid FROM ref_log l " +
        "WHERE l.new IN (SELECT value FROM json_each(?1)) AND l.seq <= ?2 AND l.ref NOT LIKE ?3 " +
        "AND NOT EXISTS (SELECT 1 FROM ref_log r WHERE r.ref = l.ref AND r.replaced = 1 AND r.seq > l.seq AND r.seq <= ?2) " +
        "AND (SELECT t.new FROM ref_log t WHERE t.ref = l.ref AND t.seq <= ?2 ORDER BY t.seq DESC LIMIT 1) " +
        "IN (SELECT value FROM json_each(?4))",
      JSON.stringify(oids),
      seq,
      QUEUE_REFS + "%",
      JSON.stringify(heads),
    )
    .toArray()
    .map((r) => r.oid);
}

/** The seq of `ref`'s latest update that replaced its old tip, or 0 (ref_log_replaced). */
function selectLastReplaced(sql: SqlStorage, ref: string): number {
  return (
    sql
      .exec<{ seq: number }>(
        "SELECT seq FROM ref_log WHERE ref = ? AND replaced = 1 ORDER BY seq DESC LIMIT 1",
        ref,
      )
      .toArray()[0]?.seq ?? 0
  );
}

/** How many of the default branch's latest earlier tips a push is told of, before they thin out. */
const EARLIER_LATEST = 16;
/** And of its first: a large history arrives in several pushes of up to 100 MB each, when the repository is new. */
const EARLIER_FIRST = 16;

/**
 * Earlier tips of `ref` that its tip still holds, newest first, for a push to be told of (`.have`).
 * git sends whatever it can't tell the server has, and it can tell only from the tips it's told: a
 * clone a few pushes behind holds none of today's, so without these a small new branch went up with
 * the repository's whole history (githost#920). The latest are all named. Past them each is twice as
 * far back as the one before, so a clone however far behind finds one at most about as far again
 * behind its own. The first are all named too: between two tips a repository's later pushes seldom add up to much, but
 * those that brought its history in do, and a clone from among them would send them again. A long log answers some
 * forty. None from before the ref's last replacement
 * (selectHeldTips' rule): those commits may be gone, and git would leave out what isn't here.
 */
function selectEarlierTips(sql: SqlStorage, ref: string): string[] {
  const from = selectLastReplaced(sql, ref);
  const latest = sql
    .exec<{ seq: number; oid: string }>(
      "SELECT seq, new AS oid FROM ref_log WHERE ref = ? AND seq >= ? ORDER BY seq DESC LIMIT ?",
      ref,
      from,
      EARLIER_LATEST + 1,
    )
    .toArray();
  const top = latest[0];
  const last = latest.at(-1);
  if (top === undefined || last === undefined) return [];
  const oids = new Set(latest.map((r) => r.oid));
  if (latest.length > EARLIER_LATEST) {
    for (
      let back = 2 * (top.seq - last.seq);
      top.seq - back > from;
      back *= 2
    ) {
      const older = sql
        .exec<{ oid: string }>(
          "SELECT new AS oid FROM ref_log WHERE ref = ? AND seq >= ? AND seq <= ? ORDER BY seq DESC LIMIT 1",
          ref,
          from,
          top.seq - back,
        )
        .toArray()[0];
      if (older === undefined) break;
      oids.add(older.oid);
    }
    const first = sql
      .exec<{ oid: string }>(
        "SELECT new AS oid FROM ref_log WHERE ref = ? AND seq >= ? ORDER BY seq LIMIT ?",
        ref,
        from,
        EARLIER_FIRST,
      )
      .toArray();
    for (const { oid } of first.toReversed()) oids.add(oid);
  }
  oids.delete(top.oid);
  oids.delete(ZERO_OID);
  return [...oids];
}

/** The most updates `hasHeld` reads: the first that set the commit, which a branch cut from it follows. */
const HELD_READ = 50;

/**
 * Whether `ref`'s history holds `oid` by its log alone: the ref was set to it, and has only moved
 * forward since. Never wrongly true. False when the log can't say: the commit came in under another
 * tip, or before the log began. Two index probes and at most HELD_READ rows, whatever the
 * repository's size (ref_log_new named, since the planner could walk all of `ref`'s updates).
 */
function hasHeld(sql: SqlStorage, ref: string, oid: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM (SELECT ref FROM ref_log INDEXED BY ref_log_new " +
          "WHERE new = ? AND seq >= ? ORDER BY seq LIMIT ?) WHERE ref = ? LIMIT 1",
        oid,
        selectLastReplaced(sql, ref),
        HELD_READ,
        ref,
      )
      .toArray().length > 0
  );
}

/** Whether a ref points at `oid` now: any ref's target (refs_peeled, refs_oid), or `ref`'s own tag object. */
function isTip(sql: SqlStorage, ref: string, oid: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM refs WHERE peeled = ?1 OR (peeled IS NULL AND oid = ?1) " +
          "UNION ALL SELECT 1 FROM refs WHERE name = ?2 AND oid = ?1 LIMIT 1",
        oid,
        ref,
      )
      .toArray().length > 0
  );
}

/** What `ref` points at, or last pointed at when it's gone; null when it never existed. */
function selectLastTip(sql: SqlStorage, ref: string): string | null {
  const now = selectRef(sql, ref)?.oid;
  if (now !== undefined) return now;
  return (
    sql
      .exec<{ old: string }>(
        "SELECT old FROM ref_log WHERE ref = ? ORDER BY seq DESC LIMIT 1",
        ref,
      )
      .toArray()[0]?.old ?? null
  );
}

/** How many of a branch's latest moves selectTipBefore looks through for one by its time. */
const TIP_BEFORE_MOVES = 50;

/**
 * What `ref` pointed at before the move that first put `oid` there or, with none, before its last move at
 * or before `at`, among its latest TIP_BEFORE_MOVES; undefined when neither is found. The first: a branch
 * set back to `oid` later moved from a tip that already had it, and branches made from `oid`, any
 * number of them, come after it in ref_log_new.
 */
function selectTipBefore(
  sql: SqlStorage,
  ref: string,
  oid: string | null,
  at: number,
): string | undefined {
  const set = sql
    .exec<{ old: string }>(
      "SELECT old FROM ref_log INDEXED BY ref_log_new WHERE new = ? AND ref = ? ORDER BY seq LIMIT 1",
      oid,
      ref,
    )
    .toArray()[0];
  if (set !== undefined) return set.old;
  return sql
    .exec<{ old: string }>(
      "SELECT old FROM (SELECT old, at, seq FROM ref_log WHERE ref = ? ORDER BY seq DESC LIMIT ?) WHERE at <= ? ORDER BY seq DESC LIMIT 1",
      ref,
      TIP_BEFORE_MOVES,
      at,
    )
    .toArray()[0]?.old;
}

/** A move of a ref, as what one push did to it. */
type PushedRow = {
  readonly seq: number;
  readonly old: string;
  readonly new: string;
  readonly act: number;
  readonly agentId: number | null;
  readonly session: string | null;
  readonly reason: Repo.RefReason;
  readonly replaced: number;
  readonly at: Repo.Millis;
};
const PUSHED_ROW =
  "seq, old, new, act, agent_id AS agentId, session, reason, replaced, at";

/**
 * The move of `ref` that brought commit `oid`: the one that first put it at the tip, or else the first among the latest
 * TIP_BEFORE_MOVES since `at`, when the commit was made. The second is a guess by the clock, so whoever uses it makes sure
 * that the commit is in it (githost#1114). Undefined when there's neither.
 */
function selectPushWith(
  sql: SqlStorage,
  ref: string,
  oid: string,
  at: number,
): PushedRow | undefined {
  return (
    sql
      .exec<PushedRow>(
        `SELECT ${PUSHED_ROW} FROM ref_log INDEXED BY ref_log_new WHERE new = ? AND ref = ? ORDER BY seq LIMIT 1`,
        oid,
        ref,
      )
      .toArray()[0] ??
    sql
      .exec<PushedRow>(
        `SELECT ${PUSHED_ROW} FROM (SELECT * FROM ref_log WHERE ref = ? ORDER BY seq DESC LIMIT ?) WHERE at >= ? ORDER BY seq LIMIT 1`,
        ref,
        TIP_BEFORE_MOVES,
        at,
      )
      .toArray()[0]
  );
}

/** The moves of a ref on each side of a push that are looked through for the rest of its pusher's work. */
const PUSHES_AROUND = 20;

/** The pushes of `ref` that whoever made `row` made in the same session, near it. */
interface PushesAround {
  /** Those with nothing between them, `row` among them, oldest first. */
  readonly run: readonly PushedRow[];
  /** Where the others left the ref, oldest first: somebody else's work, or a merge, stands between. */
  readonly apart: readonly string[];
}

/**
 * What `row`'s pusher put on `ref` around it (githost#1114): agents push a job in several steps, often with a tidy-up last,
 * so one push alone can be a deleted file while the work is in the push before it. Two seeks of ref_log_ref.
 */
function selectPushesAround(
  sql: SqlStorage,
  ref: string,
  row: PushedRow,
): PushesAround {
  const before = sql
    .exec<PushedRow>(
      `SELECT ${PUSHED_ROW} FROM ref_log WHERE ref = ? AND seq < ? ORDER BY seq DESC LIMIT ?`,
      ref,
      row.seq,
      PUSHES_AROUND,
    )
    .toArray();
  const after = sql
    .exec<PushedRow>(
      `SELECT ${PUSHED_ROW} FROM ref_log WHERE ref = ? AND seq > ? ORDER BY seq LIMIT ?`,
      ref,
      row.seq,
      PUSHES_AROUND,
    )
    .toArray();
  const theirs = (r: PushedRow): boolean =>
    r.agentId === row.agentId &&
    r.session === row.session &&
    r.reason === row.reason &&
    r.new !== ZERO_OID;
  // A push that made the ref or replaced what was there builds on nothing before it.
  const builds = (r: PushedRow): boolean =>
    r.old !== ZERO_OID && r.replaced === 0;
  const endsAt = (n: number, all: readonly PushedRow[]): number =>
    n < 0 ? all.length : n;
  const back = builds(row)
    ? endsAt(
        before.findIndex((r) => !theirs(r) || !builds(r)),
        before,
      )
    : 0;
  const on = endsAt(
    after.findIndex((r) => !theirs(r) || !builds(r)),
    after,
  );
  return {
    run: [...before.slice(0, back).reverse(), row, ...after.slice(0, on)],
    apart: [...before.slice(back).reverse(), ...after.slice(on)]
      .filter(theirs)
      .map((r) => r.new),
  };
}

/** One row of the acceptance log: who by name, as recorded, and the update. */
type AcceptanceLogRow = {
  readonly seq: number;
  readonly ref: string;
  readonly old: string;
  readonly new: string;
  readonly login: string | null;
  readonly agentOwnerId: number | null;
};

/** Up to `limit` rows after `after` and at most `upTo`, oldest first: one page of the stream. */
function selectAcceptanceLog(
  sql: SqlStorage,
  after: number,
  upTo: number,
  limit: number,
): AcceptanceLogRow[] {
  return sql
    .exec<AcceptanceLogRow>(
      "SELECT l.seq AS seq, l.ref AS ref, l.old AS old, l.new AS new, a.login AS login, " +
        "l.agent_owner_id AS agentOwnerId FROM ref_log l LEFT JOIN acts a ON a.id = l.act " +
        "WHERE l.seq > ? AND l.seq <= ? ORDER BY l.seq LIMIT ?",
      after,
      upTo,
      limit,
    )
    .toArray();
}

/** The act that last put `oid` at the tip of `ref`, as its log says; undefined when none did. */
function selectPushAct(
  sql: SqlStorage,
  ref: string,
  oid: string,
): Acts.Val | undefined {
  const row = sql
    .exec<{ act: number }>(
      "SELECT act FROM ref_log WHERE new = ? AND ref = ? ORDER BY seq DESC LIMIT 1",
      oid,
      ref,
    )
    .toArray()[0];
  return row === undefined ? undefined : ActsSql.select(sql, row.act);
}

/** When `ref` was last made, as its log says, and by whom (null: no account); null: never logged. Its moves since, by ref_log_ref. */
const made = (
  sql: SqlStorage,
  ref: string,
): { readonly at: number; readonly agentId: number | null } | null =>
  sql
    .exec<{ at: number; agentId: number | null }>(
      "SELECT at, agent_id AS agentId FROM ref_log WHERE ref = ? AND +old = ? ORDER BY seq DESC LIMIT 1",
      ref,
      ZERO_OID,
    )
    .toArray()[0] ?? null;

/** `ref`'s last move, as its log says: when, and by whom (null: no account). One seek of ref_log_ref; null: never logged. */
function lastMove(
  sql: SqlStorage,
  ref: string,
): {
  readonly at: number;
  readonly agentId: number | null;
  readonly ownerId: number | null;
} | null {
  return (
    sql
      .exec<{ at: number; agentId: number | null; ownerId: number | null }>(
        "SELECT at, agent_id AS agentId, agent_owner_id AS ownerId FROM ref_log WHERE ref = ? ORDER BY seq DESC LIMIT 1",
        ref,
      )
      .toArray()[0] ?? null
  );
}

/** The act that last moved `ref`, as its log says; nobody's when no account did, or it never moved. */
function lastMover(sql: SqlStorage, ref: string): Acts.Val {
  const row = sql
    .exec<{ act: number }>(
      "SELECT act FROM ref_log WHERE ref = ? ORDER BY seq DESC LIMIT 1",
      ref,
    )
    .toArray()[0];
  return ActsSql.select(sql, row?.act ?? Acts.NOBODY);
}

/**
 * When `ref` first moved on from `from`, as its log says; from null, or a tip it never had: when it
 * last moved. Null: it never did.
 */
function movedFromAt(
  sql: SqlStorage,
  ref: string,
  from: Repo.Oid | null,
): number | null {
  return sql
    .exec<{ at: number | null }>(
      "SELECT coalesce(" +
        "(SELECT at FROM ref_log WHERE ref = ?1 AND seq > (SELECT max(seq) FROM ref_log WHERE ref = ?1 AND new = ?2) ORDER BY seq LIMIT 1), " +
        "(SELECT at FROM ref_log WHERE ref = ?1 ORDER BY seq DESC LIMIT 1)) AS at",
      ref,
      from,
    )
    .one().at;
}

/** The log's last seq now, 0 for none. */
function lastLogSeq(sql: SqlStorage): number {
  return (
    sql
      .exec<{ seq: number | null }>("SELECT max(seq) AS seq FROM ref_log")
      .one().seq ?? 0
  );
}

type KeptRow = {
  readonly seq: number;
  readonly ref: string;
  readonly oid: string;
  readonly peeled: string | null;
  readonly at: number;
  readonly new: string;
  readonly logReason: Repo.RefReason;
  readonly agentId: number | null;
  readonly agentOwnerId: number | null;
  readonly act: number;
};

const KEPT_COLUMNS =
  "k.seq AS seq, k.ref AS ref, k.oid AS oid, k.peeled AS peeled, k.at AS at, l.new AS new, " +
  "l.reason AS logReason, l.agent_id AS agentId, l.agent_owner_id AS agentOwnerId, l.act AS act";

/** Kept tips with the log row that replaced them (same seq: one primary-key probe each). */
const KEPT_FROM = "kept_tips k JOIN ref_log l ON l.seq = k.seq";

function fromKeptRow(sql: SqlStorage, r: KeptRow): Refs.KeptVal {
  return {
    seq: r.seq,
    ref: r.ref,
    oid: r.oid,
    peeled: r.peeled,
    at: r.at,
    expiresAt: r.at + RESTORE_WINDOW_MS,
    reason:
      r.new === ZERO_OID
        ? "deletion"
        : r.logReason === "restore"
          ? "restore"
          : "force_push",
    by:
      r.agentId === null
        ? null
        : { accountId: r.agentId, ownerId: r.agentOwnerId },
    kind: Acts.kindOf(ActsSql.select(sql, r.act)),
  };
}

/** One kept tip, by the seq of the update that replaced it. */
function selectKept(sql: SqlStorage, seq: number): Refs.KeptVal | undefined {
  const row = sql
    .exec<KeptRow>(
      `SELECT ${KEPT_COLUMNS} FROM ${KEPT_FROM} WHERE k.seq = ?`,
      seq,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromKeptRow(sql, row);
}

/** A page of kept tips, newest first: one ref's (kept_tips_ref), or every ref's (the primary key). */
function selectKeptMany(sql: SqlStorage, q: Refs.KeptQuery): Refs.KeptVal[] {
  const before = q.before ?? Number.MAX_SAFE_INTEGER;
  const rows =
    q.ref === null
      ? sql.exec<KeptRow>(
          `SELECT ${KEPT_COLUMNS} FROM ${KEPT_FROM} WHERE k.seq < ? ORDER BY k.seq DESC LIMIT ? OFFSET ?`,
          before,
          q.limit,
          q.skip,
        )
      : sql.exec<KeptRow>(
          `SELECT ${KEPT_COLUMNS} FROM ${KEPT_FROM} WHERE k.ref = ? AND k.seq < ? ORDER BY k.seq DESC LIMIT ? OFFSET ?`,
          q.ref,
          before,
          q.limit,
          q.skip,
        );
  return rows.toArray().map((r) => fromKeptRow(sql, r));
}

/** How many kept tips one deleted-refs page reads at most, whatever it finds. */
const DELETED_SCAN = 500;

/**
 * Deleted refs, newest deletion first: kept tips whose update was a deletion and whose ref doesn't
 * exist now. Reads at most DELETED_SCAN kept tips, so a page can come back short (or empty) with a
 * `next`: the bound is on work, not on what's found. A ref deleted twice shows once per page.
 */
function selectKeptDeleted(
  sql: SqlStorage,
  before: number | null,
  limit: number,
  skip = 0,
): Refs.KeptDeletedPage {
  const rows = sql
    .exec<KeptRow & { readonly live: number }>(
      `SELECT ${KEPT_COLUMNS}, EXISTS (SELECT 1 FROM refs r WHERE r.name = k.ref) AS live ` +
        `FROM ${KEPT_FROM} WHERE k.seq < ? ORDER BY k.seq DESC LIMIT ?`,
      before ?? Number.MAX_SAFE_INTEGER,
      DELETED_SCAN,
    )
    .toArray();
  const items: Refs.KeptVal[] = [];
  const seen = new Set<string>();
  let passed = 0;
  let next: number | null = null;
  for (const r of rows) {
    if (items.length === limit) {
      next = items.at(-1)?.seq ?? null;
      break;
    }
    if (r.new === ZERO_OID && r.live === 0 && !seen.has(r.ref)) {
      seen.add(r.ref);
      if (passed++ < skip) continue;
      items.push(fromKeptRow(sql, r));
    }
    next = rows.length === DELETED_SCAN ? r.seq : null;
  }
  if (skip > 0 && items.length < limit && rows.length === DELETED_SCAN)
    throw pastCounting();
  return { items, next };
}

/** How many kept tips one expiry pass deletes at most. */
const EXPIRE_PAGE = 500;

/**
 * Forget kept tips past the window (kept_tips_at), or kept at or before an administrator's `asked`
 * (askExpireKept), a page at a time. `due` is when to look again: now when a full page went (more
 * may be due), the oldest left's expiry, or null when none are left, which also disarms (deletes the
 * kept_expiry mark), so the next kept tip arms it again. `expired`: how many went, whose objects
 * reclaim may now take; `asked`: whether an administrator asked for them now.
 */
function expireKept(
  sql: SqlStorage,
  now: number,
): { due: number | null; expired: number; asked: boolean } {
  const mark = sql
    .exec<{ asked: number | null }>(
      "SELECT asked FROM kept_expiry WHERE id = 1",
    )
    .toArray()[0];
  const asked = mark?.asked ?? null;
  const cutoff = Math.max(now - RESTORE_WINDOW_MS, asked ?? 0);
  // Counted by what it returns: rowsWritten has the rows its triggers write too (the roots log's).
  const expired = sql
    .exec(
      "DELETE FROM kept_tips WHERE seq IN (SELECT seq FROM kept_tips WHERE at <= ? ORDER BY at LIMIT ?) RETURNING seq",
      cutoff,
      EXPIRE_PAGE,
    )
    .toArray().length;
  const oldest = sql
    .exec<{ at: number }>("SELECT at FROM kept_tips ORDER BY at LIMIT 1")
    .toArray()[0];
  if (oldest === undefined) {
    sql.exec("DELETE FROM kept_expiry WHERE id = 1");
    return { due: null, expired, asked: asked !== null };
  }
  // A full page under an ask goes on at once; a short one has taken all it asked for.
  const more = expired === EXPIRE_PAGE;
  const due = more ? now : Math.max(now, oldest.at + RESTORE_WINDOW_MS);
  sql.exec(
    "UPDATE kept_expiry SET due = ?, asked = ? WHERE id = 1",
    due,
    more ? asked : null,
  );
  return { due, expired, asked: asked !== null };
}

/**
 * An administrator's expiry: every kept tip kept at or before `before` goes on the next pass, now,
 * not when the window ends. Brings the pass forward to now, ahead of background work: someone is
 * waiting. Recorded as `by`'s removal (null: a site administrator's) when there's any to take. → how
 * many kept tips there are now.
 */
function askExpireKept(
  sql: SqlStorage,
  before: number,
  by: Repo.Actor | null,
  now: number,
): number {
  const { n: tips } = sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM kept_tips WHERE at <= ?",
      before,
    )
    .one();
  if (tips > 0)
    insertKeptRemoval(sql, { ref: null, replacedAt: null, tips, by, at: now });
  sql.exec(
    "INSERT INTO kept_expiry (id, due, asked) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET due = excluded.due, asked = excluded.asked",
    now,
    before,
  );
  QueueSql.ensure(
    sql,
    { type: "refs/expire-kept" },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
  );
  return sql.exec<{ n: number }>("SELECT count(*) AS n FROM kept_tips").one().n;
}

/**
 * A page of the log below seq `before`, newest first: its titles go. The seq the page ended at, or undefined once the
 * log is through. Only rows with a title are written.
 */
function clearTitles(
  sql: SqlStorage,
  before: number,
  limit: number,
): number | undefined {
  const rows = sql
    .exec<{ seq: number; titled: number }>(
      "SELECT seq, title IS NOT NULL AS titled FROM ref_log WHERE seq < ? ORDER BY seq DESC LIMIT ?",
      before,
      limit,
    )
    .toArray();
  for (const r of rows)
    if (r.titled !== 0)
      sql.exec("UPDATE ref_log SET title = NULL WHERE seq = ?", r.seq);
  return rows.length < limit ? undefined : rows.at(-1)?.seq;
}

/** Those of `oids` that a push moved `ref` to: a seek of ref_log_new each. */
function selectPushedTo(
  sql: SqlStorage,
  ref: string,
  oids: readonly Repo.Oid[],
): ReadonlySet<Repo.Oid> {
  return new Set(
    sql
      .exec<{ oid: string }>(
        "SELECT DISTINCT l.new AS oid FROM json_each(?) o JOIN ref_log l ON l.new = o.value " +
          "WHERE l.ref = ? AND l.reason IN ('push', 'bypass')",
        JSON.stringify(oids),
        ref,
      )
      .toArray()
      .map((r) => r.oid),
  );
}

/** What the ref's newest move was titled, where that move put it at `oid`: one seek of ref_log_ref. */
function selectTitle(
  sql: SqlStorage,
  ref: string,
  oid: unknown,
): string | null {
  const row = sql
    .exec<{ new: string; title: string | null }>(
      "SELECT new, title FROM ref_log WHERE ref = ? ORDER BY seq DESC LIMIT 1",
      ref,
    )
    .toArray()[0];
  return row !== undefined && row.new === oid ? row.title : null;
}

/** ref_log's last seq: 0 when nothing was ever logged. */
function selectLogSeq(sql: SqlStorage): number {
  return (
    sql
      .exec<{ seq: number | null }>("SELECT max(seq) AS seq FROM ref_log")
      .one().seq ?? 0
  );
}

/**
 * The first ref to move away from a commit since ref_log's `seq`, and how: a deletion or a forced
 * update (`replaced`), or a merge queue ref moved or deleted, which never keeps its tip. What a clone's
 * cover holds (packs/cover-ops.ts) may be unreachable then. A range of the primary key. `kept`: whether
 * a move whose tip is kept counts (a deletion or forced update of any other ref). What a kept tip
 * reaches any reader may read by id (98, plan.ts holdsUnreadable), so a cover counted from the refs
 * needn't answer to it; a removal for good drops every cover itself (ReclaimOps.noteExpired).
 */
/** The ref_log condition of a move away: with kept tips' moves, or a merge queue ref's alone. */
const movedAway = (kept: boolean): string =>
  kept
    ? "(replaced = 1 OR (ref LIKE ?2 AND old != ?3))"
    : "(ref LIKE ?2 AND old != ?3)";

/** The newest ref_log row's seq, or 0 before any: one row, by the key. */
function selectNewestSeq(sql: SqlStorage): number {
  return (
    sql
      .exec<{ seq: number }>(
        "SELECT seq FROM ref_log ORDER BY seq DESC LIMIT 1",
      )
      .toArray()[0]?.seq ?? 0
  );
}

/** A ref_log row a ref moved away by: its seq, the ref, the tip it left, and how. */
interface MovedAway {
  readonly seq: number;
  readonly ref: string;
  readonly old: string;
  readonly how: string;
}

/**
 * The first `limit` ref_log rows after `seq` that moved a ref under `prefixes` away from its tip
 * (movedAwaySince's), oldest first. By the key from `seq` (NOT INDEXED): with the names' ranges,
 * SQLite otherwise walks ref_log_ref over every branch's history, however recent `seq` is.
 */
function movedAwayRows(
  sql: SqlStorage,
  seq: number,
  prefixes: readonly string[],
  limit: number,
  kept: boolean,
): MovedAway[] {
  const within = prefixes
    .map(
      (_, i) =>
        `(ref >= ?${String(5 + 2 * i)} AND ref < ?${String(6 + 2 * i)})`,
    )
    .join(" OR ");
  return sql
    .exec<{
      seq: number;
      ref: string;
      old: string;
      new: string;
      replaced: number;
    }>(
      `SELECT seq, ref, old, new, replaced FROM ref_log NOT INDEXED WHERE seq > ?1 AND ${movedAway(kept)} AND (${within}) ORDER BY seq LIMIT ?4`,
      seq,
      QUEUE_REFS + "%",
      ZERO_OID,
      limit,
      ...prefixes.flatMap((p) => [p, p + TOP]),
    )
    .toArray()
    .map((row) => ({
      seq: row.seq,
      ref: row.ref,
      old: row.old,
      how:
        row.new === ZERO_OID
          ? "deleted"
          : row.replaced === 1
            ? "forced"
            : "moved (a queue ref)",
    }));
}

function movedAwaySince(
  sql: SqlStorage,
  seq: number,
  prefixes: readonly string[],
  kept: boolean,
): { readonly ref: string; readonly how: string } | undefined {
  // Only refs under `prefixes` (a clone's cover: the branches and tags a clone is given), each a
  // range of names, so the ref_log rows of other refs (land.ts's queue refs, review refs) don't count.
  const within = prefixes
    .map(
      (_, i) =>
        `(ref >= ?${String(4 + 2 * i)} AND ref < ?${String(5 + 2 * i)})`,
    )
    .join(" OR ");
  const row = sql
    .exec<{ ref: string; new: string; replaced: number }>(
      `SELECT ref, new, replaced FROM ref_log NOT INDEXED WHERE seq > ?1 AND ${movedAway(kept)} AND (${within}) ORDER BY seq LIMIT 1`,
      seq,
      QUEUE_REFS + "%",
      ZERO_OID,
      ...prefixes.flatMap((p) => [p, p + TOP]),
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  const how =
    row.new === ZERO_OID
      ? "deleted"
      : row.replaced === 1
        ? "forced"
        : "moved (a queue ref)";
  return { ref: row.ref, how };
}

/** The branches and tags at any of `oids` (a JSON array, at most a few hundred), or peeled to one: one scan. */
function selectRefsAt(
  sql: SqlStorage,
  oids: string,
): { readonly name: string; readonly oid: string }[] {
  return sql
    .exec<{ name: string; oid: string }>(
      "SELECT name, CASE WHEN oid IN (SELECT value FROM json_each(?1)) THEN oid ELSE peeled END AS oid FROM refs WHERE oid IN (SELECT value FROM json_each(?1)) OR peeled IN (SELECT value FROM json_each(?1)) ORDER BY name",
      oids,
    )
    .toArray();
}

/** The kept tips at any of `oids` (a JSON array, at most a few hundred), or peeled to one: one scan. */
function selectKeptAt(
  sql: SqlStorage,
  oids: string,
): {
  readonly seq: number;
  readonly ref: string;
  readonly oid: string;
  readonly at: number;
}[] {
  return sql
    .exec<{ seq: number; ref: string; oid: string; at: number }>(
      "SELECT seq, ref, at, CASE WHEN oid IN (SELECT value FROM json_each(?1)) THEN oid ELSE peeled END AS oid FROM kept_tips WHERE oid IN (SELECT value FROM json_each(?1)) OR peeled IN (SELECT value FROM json_each(?1)) ORDER BY seq",
      oids,
    )
    .toArray();
}

/** How many tips are kept. */
function countKept(sql: SqlStorage): number {
  return sql.exec<{ n: number }>("SELECT count(*) AS n FROM kept_tips").one().n;
}

/** Remove kept tip `seq` for good; the expiry pass, if armed for it, finds it gone. → whether it was there. */
function deleteKept(sql: SqlStorage, seq: number): boolean {
  return (
    sql.exec("DELETE FROM kept_tips WHERE seq = ? RETURNING seq", seq).toArray()
      .length > 0
  );
}

/** Record a removal of kept tips before they expired: who, when and which ref, never the ids. */
function insertKeptRemoval(
  sql: SqlStorage,
  r: {
    readonly ref: string | null;
    readonly replacedAt: number | null;
    readonly tips: number;
    readonly by: Repo.Actor | null;
    readonly at: number;
  },
): void {
  sql.exec(
    "INSERT INTO kept_removals (ref, replaced_at, tips, account_id, owner_id, at) VALUES (?, ?, ?, ?, ?, ?)",
    r.ref,
    r.replacedAt,
    r.tips,
    r.by?.accountId ?? null,
    r.by?.ownerId ?? null,
    r.at,
  );
}

type KeptRemovalRow = {
  readonly id: number;
  readonly ref: string | null;
  readonly replacedAt: number | null;
  readonly tips: number;
  readonly accountId: number | null;
  readonly ownerId: number | null;
  readonly at: number;
};

/** A page of removals, newest first, below id `before`. */
function selectKeptRemovals(
  sql: SqlStorage,
  before: number | null,
  limit: number,
): Refs.KeptRemoval[] {
  return sql
    .exec<KeptRemovalRow>(
      "SELECT id, ref, replaced_at AS replacedAt, tips, account_id AS accountId, owner_id AS ownerId, at " +
        "FROM kept_removals WHERE id < ? ORDER BY id DESC LIMIT ?",
      before ?? Number.MAX_SAFE_INTEGER,
      limit,
    )
    .toArray()
    .map((r) => ({
      id: r.id,
      ref: r.ref,
      replacedAt: r.replacedAt,
      removed: r.tips,
      by:
        r.accountId === null
          ? null
          : { accountId: r.accountId, ownerId: r.ownerId },
      at: r.at,
    }));
}

/** When the expiry pass is next due, or undefined when it's disarmed. */
function selectKeptExpiryDue(sql: SqlStorage): number | undefined {
  return sql
    .exec<{ due: number }>("SELECT due FROM kept_expiry WHERE id = 1")
    .toArray()[0]?.due;
}

/**
 * HEAD's branch: the default branch when it exists, else main, master, or the first branch by
 * name. Never saved work, which nobody chose to show first. Undefined when there are no branches.
 */
function selectHead(
  sql: SqlStorage,
  defaultBranch: string,
): string | undefined {
  for (const n of [
    "refs/heads/" + defaultBranch,
    "refs/heads/main",
    "refs/heads/master",
  ])
    if (selectRef(sql, n) !== undefined) return n;
  return selectRefs(sql, {
    prefix: "refs/heads/",
    after: "",
    limit: 1,
    hideSaved: true,
  })[0]?.name;
}

export type {
  RefFactsRow as FactsRow,
  RefRow as Row,
  RefLogRow as LogRow,
  KeptRow,
  AcceptanceLogRow,
  Move,
  LastMove,
  MovedAway,
};
/**
 * What the refs keep reachable (reclaim's roots, packs/reclaim-ops.ts): every ref and kept tip, and
 * each one's peeled target. Kept tips count while they're kept, so a restore finds its objects.
 * Each a SELECT of `oid`, and its row's `rowid` as `k` (what the copy pages by), that reclaim runs inside its own SQL (into pack_job_roots, and to check a
 * moved root), so no list of them is ever held: one per column, as a DO's SQLite caps a compound
 * SELECT's terms.
 */
const REF_ROOTS: readonly string[] = [
  "SELECT rowid AS k, oid FROM refs",
  "SELECT rowid AS k, peeled AS oid FROM refs WHERE peeled IS NOT NULL",
];
/** REF_ROOTS less the server's own review refs: what a ref shows its readers, a tag's own object too. */
const SHOWN_ROOTS: readonly string[] = [
  "SELECT rowid AS k, oid FROM refs WHERE name NOT LIKE 'refs/reviews/%'",
  "SELECT rowid AS k, peeled AS oid FROM refs WHERE peeled IS NOT NULL AND name NOT LIKE 'refs/reviews/%'",
];
/** SHOWN_ROOTS less saved work: what a public repository's refs show everybody. */
const PUBLIC_ROOTS: readonly string[] = SHOWN_ROOTS.map(
  (query) => `${query} AND NOT (name >= '${ENDED}' AND name < '${ENDED_END}')`,
);
const KEPT_ROOTS: readonly string[] = [
  "SELECT rowid AS k, oid FROM kept_tips",
  "SELECT rowid AS k, peeled AS oid FROM kept_tips WHERE peeled IS NOT NULL",
];
const ROOTS: readonly string[] = [...REF_ROOTS, ...KEPT_ROOTS];

/**
 * The login `agentId` last pushed `ref` as, or null when no push of theirs kept one: who to name
 * beside a ref's work (overlap-ops.ts pushLines). One indexed read (ref_log_ref).
 */
function selectPusherLogin(
  sql: SqlStorage,
  ref: string,
  agentId: number,
): string | null {
  return (
    sql
      .exec<{ login: string }>(
        "SELECT a.login FROM ref_log l JOIN acts a ON a.id = l.act WHERE l.ref = ? AND l.agent_id = ? AND a.login IS NOT NULL ORDER BY l.seq DESC LIMIT 1",
        ref,
        agentId,
      )
      .toArray()[0]?.login ?? null
  );
}

/** A ref's last move, when it moved to `oid`: when, its place in the log, and who (undefined for githost). */
interface LastMove {
  readonly at: number;
  readonly seq: number;
  readonly by: Repo.Actor | undefined;
  readonly act: Acts.Id;
  readonly reason: Repo.RefReason;
  /** Where it was before. */
  readonly old: Repo.Oid;
}

/** A move of a ref: when, from where to where, and whether it took back what was there (1) or only added to it. */
type Move = {
  readonly at: Repo.Millis;
  readonly old: Repo.Oid;
  readonly new: Repo.Oid;
  readonly replaced: number;
};

/** `ref`'s last `limit` moves, the newest first. */
function selectMoves(sql: SqlStorage, ref: string, limit: number): Move[] {
  return sql
    .exec<Move>(
      "SELECT at, old, new, replaced FROM ref_log WHERE ref = ? ORDER BY seq DESC LIMIT ?",
      ref,
      limit,
    )
    .toArray();
}

/** The most of a ref's moves looked back through for where it was (selectTipAt). */
const TIP_AT_MOVES = 5000;

/** Where `ref` was at `at`, by its last TIP_AT_MOVES moves; undefined when it wasn't there, or they don't go back that far. */
function selectTipAt(
  sql: SqlStorage,
  ref: string,
  at: Repo.Millis,
): Repo.Oid | undefined {
  const oid = sql
    .exec<{ oid: string }>(
      "SELECT oid FROM (SELECT new AS oid, at, seq FROM ref_log WHERE ref = ? ORDER BY seq DESC LIMIT ?) WHERE at <= ? ORDER BY seq DESC LIMIT 1",
      ref,
      TIP_AT_MOVES,
      at,
    )
    .toArray()[0]?.oid;
  return oid === ZERO_OID ? undefined : oid;
}

/** `ref`'s last logged move, if it moved to `oid`; undefined when the log ends elsewhere or is empty. */
function selectLastMove(
  sql: SqlStorage,
  ref: string,
  oid: string,
): LastMove | undefined {
  const row = sql
    .exec<{
      seq: number;
      old: string;
      new: string;
      at: number;
      agentId: number | null;
      agentOwnerId: number | null;
      act: number;
      reason: Repo.RefReason;
    }>(
      "SELECT seq, old, new, at, agent_id AS agentId, agent_owner_id AS agentOwnerId, act, reason FROM ref_log " +
        "WHERE ref = ? ORDER BY seq DESC LIMIT 1",
      ref,
    )
    .toArray()[0];
  if (row === undefined || row.new !== oid) return undefined;
  return {
    at: row.at,
    seq: row.seq,
    act: row.act,
    reason: row.reason,
    old: row.old,
    by:
      row.agentId === null
        ? undefined
        : { accountId: row.agentId, ownerId: row.agentOwnerId },
  };
}

export {
  selectPushedTo,
  clearTitles,
  selectTitle,
  selectForPush,
  forgetKeptRefs as forget,
  selectHeldTips,
  selectLastMove,
  selectPusherLogin,
  iterateBranches,
  selectLogSeq,
  movedAwayRows,
  movedAwaySince,
  selectNewestSeq,
  ROOTS,
  REF_ROOTS,
  SHOWN_ROOTS,
  PUBLIC_ROOTS,
  KEPT_ROOTS,
  selectMoves,
  selectTipAt,
  selectKeptAt,
  selectRefsAt,
  countKept,
  refsMigrations as migrations,
  selectRef as select,
  selectHead,
  hasRefs,
  hasSaved,
  mayHoldSaved,
  listed,
  hasBranches,
  stillContains,
  selectRefs as selectMany,
  selectMade,
  selectContaining,
  selectNamedLike,
  countUnder,
  selectRecent,
  selectNamed,
  branchesAt,
  selectTips,
  selectKeptOids,
  countRefs as count,
  selectFacts,
  applyRefCommands as apply,
  wasTip,
  selectPushAct,
  deleteKept,
  keeps,
  insertKeptRemoval,
  selectKeptRemovals,
  hasHeld,
  selectEarlierTips,
  selectLastReplaced,
  isTip,
  selectLastTip,
  selectTipBefore,
  selectPushWith,
  selectPushesAround,
  selectRefLog as selectLog,
  logSeqFrom,
  selectFilteredLog,
  LOG_WINDOW,
  selectAcceptanceLog,
  lastLogSeq,
  lastMover,
  lastMove,
  made,
  movedFromAt,
  selectKept,
  selectKeptMany,
  selectKeptDeleted,
  expireKept,
  askExpireKept,
  selectKeptExpiryDue,
};
