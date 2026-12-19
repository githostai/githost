// The branch tips a record pass reads (record-ops.ts compute): the default branch's, the projects'
// own branches', and the RECENT moved last. The engine shows no others: it lists the newest
// hundred and walks those and the projects' branches. They're kept in one row with the ref
// generation and the count of branches, written once by each update that moves a branch, so neither
// a push nor a pass reads every branch.
//
// "Last moved" is when a branch was pushed here, where the engine orders what it's sent by commit
// time: past RECENT branches, an old commit pushed lately is listed and a newer one pushed long ago isn't.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as RefsSql from "../refs/refs-sql.ts";
import { ZERO_OID } from "../refs/refs.ts";
import * as RecordSql from "./record-sql.ts";

/** A branch's full name and its tip. */
type Tip = [name: string, oid: string];

/** One branch's move: `old` all zeros where it was made, `new` where it was deleted. */
interface Move {
  readonly name: string;
  readonly old: string;
  readonly new: string;
}

/** The row: how often a branch has moved since it was made, how many there are, and the last moved, latest first. */
interface Kept {
  readonly gen: number;
  readonly total: number;
  readonly tips: readonly Tip[];
}

const HEADS = "refs/heads/";
/** The merge queue's refs: no branch of anyone's. */
const QUEUE_REFS = "refs/heads/gh-readonly-queue/";
/** How many of the last moved a pass reads (record.rs MAX_BRANCHES: how many the engine lists). */
const RECENT = 100;
/** How many are kept: deletions may take this many less RECENT before the list is read anew. */
const KEPT = 200;

const isBranch = (name: string): boolean =>
  name.startsWith(HEADS) && !name.startsWith(QUEUE_REFS);

/** The row read from the refs themselves: the first time, and when deletions have used it up. */
function read(sql: SqlStorage, gen: number): Kept {
  return {
    gen,
    total: RecordSql.countBranches(sql, QUEUE_REFS),
    tips: RefsSql.selectRecent(sql, HEADS, "", KEPT)
      .filter((r) => isBranch(r.name))
      .map((r): Tip => [r.name, r.oid]),
  };
}

function kept(sql: SqlStorage): Kept | undefined {
  const v = RecordSql.metaGet(sql, "moved");
  return v === undefined ? undefined : (JSON.parse(v) as Kept);
}

/** Branches moved, their refs written already: in that transaction. */
function moved(sql: SqlStorage, moves: readonly Move[]): void {
  const was = kept(sql);
  const gen = generation(sql) + 1;
  const now = was === undefined ? read(sql, gen) : after(was, moves, gen);
  RecordSql.metaSet(
    sql,
    "moved",
    JSON.stringify(
      now.tips.length < Math.min(RECENT, now.total) ? read(sql, gen) : now,
    ),
  );
}

/** `was` once `moves` are made. */
function after(was: Kept, moves: readonly Move[], gen: number): Kept {
  const tips = new Map(was.tips);
  let total = was.total;
  const latest = new Map<string, string>();
  for (const m of moves) {
    if (!isBranch(m.name)) continue;
    tips.delete(m.name);
    latest.delete(m.name);
    if (m.old === ZERO_OID) total++;
    if (m.new === ZERO_OID) total--;
    else latest.set(m.name, m.new);
  }
  return { gen, total, tips: [...latest, ...tips].slice(0, KEPT) };
}

/**
 * The ref generation: moved on by every branch update, compared after a pass. Never behind the last
 * stored pass's, which an earlier counter may have taken far past this row's: a pass that read as older
 * than what's stored would store nothing.
 */
const generation = (sql: SqlStorage): number =>
  Math.max(kept(sql)?.gen ?? 0, RecordSql.summaryGen(sql));

/**
 * The tips a pass reads, by name, and how many branches there are. `named`: the full names of the
 * default branch and the projects' own, read however long ago they moved.
 */
function current(
  sql: SqlStorage,
  named: readonly string[],
): { readonly tips: Tip[]; readonly total: number } {
  const { tips: all, total } = kept(sql) ?? read(sql, 0);
  const tips = new Map(all.slice(0, RECENT));
  const missing = named.filter((n) => isBranch(n) && !tips.has(n));
  if (missing.length > 0)
    for (const r of RefsSql.selectNamed(sql, missing)) tips.set(r.name, r.oid);
  return {
    tips: [...tips].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    total,
  };
}

export { KEPT, RECENT, current, generation, moved };
export type { Move, Tip };
