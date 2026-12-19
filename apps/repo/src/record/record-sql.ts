// The record aspect's tables (migrations/record). Only this module writes them. Every read is
// bounded: the summary, a page of projects, the agents who worked here last.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import type * as Repo from "../repo/repo.ts";
import migration0001 from "../../migrations/record/0001-record.sql";
import migration0002 from "../../migrations/record/0002-board.sql";
import migration0003 from "../../migrations/record/0003-noted.sql";
import migration0004 from "../../migrations/record/0004-reach.sql";
import migration0005 from "../../migrations/record/0005-board-index.sql";
import migration0006 from "../../migrations/record/0006-decision-feed.sql";
import migration0007 from "../../migrations/record/0007-parent.sql";
import migration0008 from "../../migrations/record/0008-renames.sql";
import migration0009 from "../../migrations/record/0009-assigned-by.sql";
import migration0010 from "../../migrations/record/0010-parent-from-top.sql";
import migration0011 from "../../migrations/record/0011-changed-keys.sql";
import migration0012 from "../../migrations/record/0012-workers.sql";
import migration0013 from "../../migrations/record/0013-unfound.sql";
import migration0014 from "../../migrations/record/0014-no-decisions.sql";
import migration0015 from "../../migrations/record/0015-rewritten.sql";
import migration0016 from "../../migrations/record/0016-no-close.sql";
import credit0001 from "../../migrations/record-credit/0001-credit.sql";
import retired0001 from "../../migrations/record-retired/0001-retired.sql";
import * as Record_ from "./record.ts";

const migrations: readonly Migration[] = [
  { aspect: "record", version: 1, name: "record", sql: migration0001 },
  { aspect: "record", version: 2, name: "board", sql: migration0002 },
  { aspect: "record", version: 3, name: "noted", sql: migration0003 },
  { aspect: "record", version: 4, name: "reach", sql: migration0004 },
  { aspect: "record", version: 5, name: "board-index", sql: migration0005 },
  { aspect: "record", version: 6, name: "decision-feed", sql: migration0006 },
  { aspect: "record", version: 7, name: "parent", sql: migration0007 },
  { aspect: "record", version: 8, name: "renames", sql: migration0008 },
  { aspect: "record", version: 9, name: "assigned-by", sql: migration0009 },
  {
    aspect: "record",
    version: 10,
    name: "parent-from-top",
    sql: migration0010,
  },
  { aspect: "record", version: 11, name: "changed-keys", sql: migration0011 },
  { aspect: "record", version: 12, name: "workers", sql: migration0012 },
  { aspect: "record", version: 13, name: "unfound", sql: migration0013 },
  { aspect: "record", version: 14, name: "no-decisions", sql: migration0014 },
  { aspect: "record", version: 15, name: "rewritten", sql: migration0015 },
  { aspect: "record", version: 16, name: "no-close", sql: migration0016 },
  // Its own aspect, so it runs once on every object whatever versions of record it has recorded:
  // an object can hold a record/16 from a history main doesn't have, which a record/16 here would
  // be taken for and skipped. It reads commit_pushes, whose aspect comes before this list.
  { aspect: "record-credit", version: 1, name: "credit", sql: credit0001 },
  // Its own aspect for the same reason: the queued messages issue files left, which nothing receives.
  { aspect: "record-retired", version: 1, name: "retired", sql: retired0001 },
];

// ---- meta ----

type MetaKey =
  /** The branches moved last, how many there are, and the ref generation (record-tips.ts). */
  "moved" | "armed" | "places";

function metaGet(sql: SqlStorage, k: MetaKey): string | undefined {
  return sql
    .exec<{ v: string }>("SELECT v FROM record_meta WHERE k = ?", k)
    .toArray()[0]?.v;
}

function metaSet(sql: SqlStorage, k: MetaKey, v: string | undefined): void {
  if (v === undefined) sql.exec("DELETE FROM record_meta WHERE k = ?", k);
  else
    sql.exec(
      "INSERT INTO record_meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v",
      k,
      v,
    );
}

/** How many branches there are but those under `queue`: a scan of them all, for record-tips.ts's first read. */
function countBranches(sql: SqlStorage, queue: string): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT count(*) AS n FROM refs WHERE name >= 'refs/heads/' AND name < 'refs/heads0' AND substr(name, 1, ?) <> ?",
      queue.length,
      queue,
    )
    .one().n;
}

// ---- summary and projects ----

type SummaryRow = {
  readonly githost: number;
  readonly body: string;
  readonly gen: number;
  readonly computed_at: number;
};

function selectSummary(sql: SqlStorage): SummaryRow | undefined {
  return sql
    .exec<SummaryRow>(
      "SELECT githost, body, gen, computed_at FROM record_summary WHERE id = 1",
    )
    .toArray()[0];
}

/** The ref generation the last pass to store was at; 0 before any. */
function summaryGen(sql: SqlStorage): number {
  return (
    sql
      .exec<{ readonly gen: number }>(
        "SELECT gen FROM record_summary WHERE id = 1",
      )
      .toArray()[0]?.gen ?? 0
  );
}

/** Whether the last pass found `.githost/config` on the default branch (false before any pass). */
function hasRecord(sql: SqlStorage): boolean {
  return (
    sql
      .exec<{ readonly githost: number }>(
        "SELECT githost FROM record_summary WHERE id = 1",
      )
      .toArray()[0]?.githost === 1
  );
}

function putSummary(
  sql: SqlStorage,
  githost: boolean,
  body: Record_.Stored | null,
  g: number,
  now: number,
): void {
  sql.exec(
    "INSERT OR REPLACE INTO record_summary (id, githost, body, gen, computed_at) VALUES (1, ?, ?, ?, ?)",
    githost ? 1 : 0,
    JSON.stringify(body),
    g,
    now,
  );
}

/** A project as a pass stores it: its facts, status document and activity. */
interface StoredProject {
  readonly project: Record_.Project;
  readonly doc: Record_.Doc | null;
  readonly activity: readonly Record_.Activity[];
}

/**
 * Make the stored projects these (at most 500, record.rs MAX_PROJECTS): a project is written when
 * what's stored differs, and one that's gone is deleted, so a pass that changed none writes nothing.
 */
function replaceProjects(
  sql: SqlStorage,
  projects: readonly StoredProject[],
): void {
  sql
    .exec(
      "DELETE FROM record_projects WHERE path NOT IN (SELECT value FROM json_each(?)) RETURNING path",
      JSON.stringify(projects.map((p) => p.project.path)),
    )
    .toArray();
  for (const p of projects)
    sql.exec(
      "INSERT INTO record_projects (path, parent, last_at, body, doc, activity) VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (path) DO UPDATE SET parent = excluded.parent, last_at = excluded.last_at, body = excluded.body, " +
        "doc = excluded.doc, activity = excluded.activity " +
        "WHERE parent IS NOT excluded.parent OR last_at IS NOT excluded.last_at OR body IS NOT excluded.body " +
        "OR doc IS NOT excluded.doc OR activity IS NOT excluded.activity",
      p.project.path,
      p.project.parent,
      p.project.last?.at ?? null,
      JSON.stringify(p.project),
      p.doc === null ? null : JSON.stringify(p.doc),
      JSON.stringify(p.activity),
    );
}

/** The agents whose commits a pass read, kept: seen again, each is the latest. */
function putWorkers(
  sql: SqlStorage,
  accounts: readonly Repo.AccountId[],
  now: number,
): void {
  if (accounts.length === 0) return;
  sql.exec(
    "INSERT INTO record_workers (account_id, seen_at) SELECT value, ? FROM json_each(?) WHERE true " +
      "ON CONFLICT (account_id) DO UPDATE SET seen_at = excluded.seen_at",
    now,
    JSON.stringify(accounts),
  );
}

/** The agents who have worked here, the latest first, at most Record.WORKERS. */
function selectWorkers(sql: SqlStorage): Repo.AccountId[] {
  return sql
    .exec<{ account_id: number }>(
      "SELECT account_id FROM record_workers ORDER BY seen_at DESC, account_id DESC LIMIT ?",
      Record_.WORKERS,
    )
    .toArray()
    .map((r) => r.account_id);
}

type ProjectRow = {
  readonly body: string;
  readonly doc: string | null;
  readonly activity: string;
};

function parseProject(r: ProjectRow): StoredProject {
  return {
    project: JSON.parse(r.body) as Record_.Project,
    doc: r.doc === null ? null : (JSON.parse(r.doc) as Record_.Doc),
    activity: JSON.parse(r.activity) as Record_.Activity[],
  };
}

function selectProject(
  sql: SqlStorage,
  path: string,
): StoredProject | undefined {
  const r = sql
    .exec<ProjectRow>(
      "SELECT body, doc, activity FROM record_projects WHERE path = ?",
      path,
    )
    .toArray()[0];
  return r === undefined ? undefined : parseProject(r);
}

/**
 * Everything strictly below project `p`, as a range on the path key (the root: every other path):
 * `p/` sorts just before its descendants and `p0` (the code point after '/') just after them.
 */
function belowRange(p: string): {
  readonly where: string;
  readonly args: string[];
} {
  return p === ""
    ? { where: "path != ''", args: [] }
    : { where: "path > ? AND path < ?", args: [p + "/", p + "0"] };
}

/** The projects directly below `parent`, most recently active first, at most `limit`, and how many. */
function selectChildren(
  sql: SqlStorage,
  parent: string,
  limit: number,
): { readonly items: Record_.ProjectPage[]; readonly total: number } {
  const items = sql
    .exec<ProjectRow & { readonly below: number }>(
      "SELECT body, doc, activity, " +
        "(SELECT COUNT(*) FROM record_projects d WHERE d.path > c.path || '/' AND d.path < c.path || '0') AS below " +
        "FROM record_projects c WHERE parent = ? ORDER BY last_at DESC NULLS LAST, path LIMIT ?",
      parent,
      limit,
    )
    .toArray()
    .map((r) => ({ ...parseProject(r).project, below: r.below }));
  const total = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM record_projects WHERE parent = ?",
      parent,
    )
    .one().n;
  return { items, total };
}

/** Projects at and below `under` (the root: every one), by path after `after` (null: from the first), at most `limit`. */
function selectProjects(
  sql: SqlStorage,
  under: string,
  after: string | null,
  limit: number,
): Record_.ProjectPage[] {
  const b = belowRange(under);
  return sql
    .exec<ProjectRow & { readonly below: number }>(
      "SELECT body, doc, activity, " +
        "(SELECT COUNT(*) FROM record_projects d WHERE CASE WHEN c.path = '' THEN d.path != '' " +
        "ELSE d.path > c.path || '/' AND d.path < c.path || '0' END) AS below " +
        "FROM record_projects c WHERE (c.path = ? OR (" +
        b.where.replaceAll("path", "c.path") +
        ")) AND (? IS NULL OR c.path > ?) ORDER BY c.path LIMIT ?",
      under,
      ...b.args,
      after,
      after,
      limit,
    )
    .toArray()
    .map((r) => ({ ...parseProject(r).project, below: r.below }));
}

/** How many projects are below `p`, at any depth (at most 500, record.rs MAX_PROJECTS). */
function countBelow(sql: SqlStorage, p: string): number {
  const b = belowRange(p);
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM record_projects WHERE " + b.where,
      ...b.args,
    )
    .one().n;
}

/** The activity of the projects below `p` (each project's own, at most 20 commits). */
function selectActivityBelow(sql: SqlStorage, p: string): Record_.Activity[] {
  const b = belowRange(p);
  return sql
    .exec<{ activity: string }>(
      "SELECT activity FROM record_projects WHERE " + b.where,
      ...b.args,
    )
    .toArray()
    .flatMap((r) => JSON.parse(r.activity) as Record_.Activity[]);
}

export type { SummaryRow, StoredProject };
export {
  migrations,
  metaGet,
  metaSet,
  countBranches,
  selectSummary,
  summaryGen,
  hasRecord,
  putSummary,
  replaceProjects,
  putWorkers,
  selectWorkers,
  selectProject,
  selectChildren,
  selectProjects,
  countBelow,
  selectActivityBelow,
};
