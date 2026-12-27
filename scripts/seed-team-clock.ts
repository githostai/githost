// `node scripts/seed-team-clock.ts <state dir> <seed.json>`: move what the host recorded during seed-team onto the
// story's day. githost has no clock of its own to set (test switches don't ship), so everything a seed makes reads
// "just now", and a page judged on it reads false. seed-team runs its acts oldest first and notes, before each, when
// it really ran and how many minutes before the story's end it happened (`clock` in seed.json). This maps each time
// the host stored in that window, piecewise between those points, onto the story: the seed's last act is now, its
// first about a day ago. The data is still what githost's routes made; only the times move.
//
// Run it with serve stopped (scripts/demo-team.ts does, then serves the state again). It rewrites Durable Objects'
// and D1's SQLite under <state dir>/workers: every integer column holding a millisecond time inside the seed's
// window, except machinery (migrations, queues, packs, Miniflare's own tables) and times that schedule something
// (leases, due times, alarms, expiries), which stay where they are.
import { DatabaseSync } from "node:sqlite";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const [stateDir, seedFile] = process.argv.slice(2);
if (stateDir === undefined || seedFile === undefined)
  throw new Error(
    "usage: node scripts/seed-team-clock.ts <state dir> <seed.json>",
  );
const seed = JSON.parse(readFileSync(seedFile, "utf8")) as {
  clock?: { started: number; points: [number, number][] };
};
const clock = seed.clock;
if (clock === undefined || clock.points.length < 2)
  throw new Error(`${seedFile} has no clock`);
const points = clock.points;
const MIN = 60_000;
const end = points[points.length - 1]![0];
const story = (m: number) => end - m * MIN;

/** Where a real time `t` falls in the story. */
function toStory(t: number): number {
  const first = points[0]!;
  if (t <= first[0]) return t + (story(first[1]) - first[0]);
  for (let i = 1; i < points.length; i++) {
    const [r1, m1] = points[i]!;
    if (t <= r1) {
      const [r0, m0] = points[i - 1]!;
      const f = r1 === r0 ? 1 : (t - r0) / (r1 - r0);
      return Math.round(story(m0 + (m1 - m0) * f));
    }
  }
  return t;
}

const lo = clock.started - 5 * MIN;
const hi = Date.now();
const SKIP_TABLE =
  /^(_migrations|actor_queue|_cf_|_mf_|sqlite_|pack_|packs$|d1_)/;
const SKIP_COLUMN = /lease|due|scheduled|until|expire|retry|next|alarm/i;
const SKIP_CLASS = /^(githost-engine-|miniflare-(KV|Cache|R2))/;

/** The JSON columns whose `at` or `since` is moved, in one value or in each of a list: table, column, and the table's key. */
const IN_JSON: readonly (readonly [string, string, readonly string[]])[] = [
  ["GoalRest", "rest", ["accountId", "session"]],
  ["Goal", "claim", ["accountId"]],
  ["Goal", "lastCall", ["accountId"]],
  ["job", "claim", ["id"]],
  ["job", "called", ["id"]],
  ["MachineAnswer", "used", ["accountId", "machineId"]],
  // Since when a repository's default branch fails, as its owner's Tenant keeps it for Home, and as it was last told.
  ["repos", "checks", ["repo_id"]],
  ["default_checks", "sent", ["one"]],
  // When each check that stands failed did so.
  ["default_checks_standing", "standing", ["one"]],
  ["default_checks_standing", "sent", ["one"]],
];

const files: string[] = [];
const walk = (d: string) => {
  for (const e of readdirSync(d)) {
    const p = join(d, e);
    if (statSync(p).isDirectory()) {
      if (!SKIP_CLASS.test(e)) walk(p);
    } else if (p.endsWith(".sqlite")) files.push(p);
  }
};
for (const kind of ["do", "d1"]) {
  const d = join(stateDir, "workers", kind);
  if (existsSync(d)) walk(d);
}

let moved = 0;
for (const f of files) {
  const db = new DatabaseSync(f);
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as { name: string }[];
  // Full-text indexes and their shadow tables are written through their own table, never directly.
  const virtual = (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE sql LIKE 'CREATE VIRTUAL TABLE%'",
      )
      .all() as { name: string }[]
  ).map((t) => t.name);
  db.exec("BEGIN");
  // A trigger writes the audit log from the act under way, and there's none here: a moved time is nobody's act.
  const triggers = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'")
    .all() as { name: string; sql: string }[];
  for (const t of triggers) db.exec(`DROP TRIGGER "${t.name}"`);
  for (const { name } of tables) {
    if (
      SKIP_TABLE.test(name) ||
      virtual.some((v) => name === v || name.startsWith(`${v}_`))
    )
      continue;
    const cols = (
      db.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[]
    )
      .map((c) => c.name)
      .filter((c) => !SKIP_COLUMN.test(c));
    const rowid = (
      db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(name) as {
        sql: string;
      }
    ).sql.includes("WITHOUT ROWID")
      ? null
      : "rowid";
    for (const c of cols) {
      const q = `"${c}"`;
      if (rowid !== null) {
        const rows = db
          .prepare(
            `SELECT rowid AS id, ${q} AS v FROM "${name}" WHERE typeof(${q}) = 'integer' AND ${q} BETWEEN ? AND ?`,
          )
          .all(lo, hi) as { id: number; v: number }[];
        const set = db.prepare(`UPDATE "${name}" SET ${q} = ? WHERE rowid = ?`);
        for (const r of rows) set.run(toStory(r.v), r.id);
        moved += rows.length;
        continue;
      }
      // No rowid: by value, through a negative mark so a moved time never meets one not yet moved.
      const values = db
        .prepare(
          `SELECT DISTINCT ${q} AS v FROM "${name}" WHERE typeof(${q}) = 'integer' AND ${q} BETWEEN ? AND ?`,
        )
        .all(lo, hi) as { v: number }[];
      const set = db.prepare(`UPDATE "${name}" SET ${q} = ? WHERE ${q} = ?`);
      for (const { v } of values)
        moved += Number(set.run(-toStory(v), v).changes);
      if (values.length > 0)
        db.prepare(
          `UPDATE "${name}" SET ${q} = -${q} WHERE typeof(${q}) = 'integer' AND ${q} < 0`,
        ).run();
    }
  }
  // Times kept in JSON text: a session's rest (Session.Rest), whose `at` is when it began to wait, and a goal's
  // claim and last call, whose `at` is when its agent said it's done and when that was answered. They're what a page
  // says an agent has waited "for" since. So is a failing default branch's `since`. A rest's wakeAt and lookAt schedule something, and stay.
  for (const [table, column, keys] of IN_JSON) {
    const kept = db.prepare(`PRAGMA table_info("${table}")`).all() as {
      name: string;
    }[];
    if (!kept.some((c) => c.name === column)) continue;
    const rows = db
      .prepare(
        `SELECT ${keys.join(", ")}, ${column} AS json FROM ${table} WHERE ${column} IS NOT NULL`,
      )
      .all() as Record<string, string | number>[];
    const set = db.prepare(
      `UPDATE ${table} SET ${column} = ? WHERE ${keys.map((k) => `${k} = ?`).join(" AND ")}`,
    );
    for (const r of rows) {
      type Timed = Record<string, unknown>;
      const value = JSON.parse(String(r["json"])) as Timed | Timed[];
      const told = (v: Timed): Timed => {
        const now = { ...v };
        for (const k of ["at", "since"]) {
          const t = v[k];
          if (typeof t === "number" && t >= lo && t <= hi) now[k] = toStory(t);
        }
        // Each thing a rest waits on says when it was asked.
        const { what } = v;
        if (Array.isArray(what)) now["what"] = (what as Timed[]).map(told);
        // And a failing branch, when its check last failed.
        const { last } = v;
        if (typeof last === "object" && last !== null)
          now["last"] = told(last as Timed);
        return now;
      };
      const now = Array.isArray(value) ? value.map(told) : told(value);
      const text = JSON.stringify(now);
      if (text === JSON.stringify(value)) continue;
      set.run(text, ...keys.map((k) => r[k]!));
      moved += 1;
    }
  }
  for (const t of triggers) db.exec(t.sql);
  db.exec("COMMIT");
  db.close();
}
console.log(
  `seed-team-clock: moved ${String(moved)} times in ${String(files.length)} databases onto the story's day`,
);
