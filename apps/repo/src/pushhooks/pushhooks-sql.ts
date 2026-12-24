// The push hooks' tables (migrations/pushhooks): the mods a push is judged by, their runs, and
// the day's registrations. Synchronous, called inside RepoDomain's transactions.
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as AuditActs from "../audit/audit-acts.ts";
import * as ActsSql from "../acts/acts-sql.ts";
import type * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import {
  MODS_DEFAULT_PERMISSIONS,
  type ModsPermissions,
  type RegisteredHook,
  type Mod,
  type Run,
  type RunCause,
  type Schedule,
} from "@githost/hooks/types";
import migration0010 from "../../migrations/pushhooks/0010-tables.sql";
import migration0011 from "../../migrations/pushhooks/0011-no-commits.sql";
import migration0012 from "../../migrations/pushhooks/0012-no-comment-file.sql";
import migration0013 from "../../migrations/pushhooks/0013-calls.sql";
import migration0014 from "../../migrations/pushhooks/0014-start-refused.sql";
import migration0016 from "../../migrations/pushhooks/0016-running.sql";
import migration0017 from "../../migrations/pushhooks/0017-secrets.sql";
import migration0018 from "../../migrations/pushhooks/0018-failed.sql";
import migration0019 from "../../migrations/pushhooks/0019-start-words.sql";
import migration0020 from "../../migrations/pushhooks/0020-trials.sql";
import migration0021 from "../../migrations/pushhooks/0021-mods.sql";
import migration0022 from "../../migrations/pushhooks/0022-refused.sql";
import {
  REGISTERING_PER_DAY,
  type Refusals,
  RUNS_MAX,
  RUNS_PER_PUSH,
  TRIED_PER_DAY,
  type Landing,
  type Registering,
  type ModsWrite,
  type RunRow,
} from "./pushhooks.ts";

const pushhooksMigrations: readonly Migration[] = [
  { aspect: "pushhooks", version: 10, name: "tables", sql: migration0010 },
  { aspect: "pushhooks", version: 11, name: "no-commits", sql: migration0011 },
  {
    aspect: "pushhooks",
    version: 12,
    name: "no-comment-file",
    sql: migration0012,
  },
  { aspect: "pushhooks", version: 13, name: "calls", sql: migration0013 },
  {
    aspect: "pushhooks",
    version: 14,
    name: "start-refused",
    sql: migration0014,
  },
  {
    aspect: "pushhooks",
    version: 15,
    name: "audit-start",
    // Wrote what stood when the log began recording mods, in every repository there was: done, and a new one
    // has nothing standing.
    run: () => undefined,
  },
  { aspect: "pushhooks", version: 16, name: "running", sql: migration0016 },
  { aspect: "pushhooks", version: 17, name: "secrets", sql: migration0017 },
  { aspect: "pushhooks", version: 18, name: "failed", sql: migration0018 },
  { aspect: "pushhooks", version: 19, name: "start-words", sql: migration0019 },
  { aspect: "pushhooks", version: 20, name: "trials", sql: migration0020 },
  { aspect: "pushhooks", version: 21, name: "mods", sql: migration0021 },
  { aspect: "pushhooks", version: 22, name: "refused", sql: migration0022 },
];

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** A page of runs, at most (and one more says there are more). */
const RUNS_PAGE_MAX = 100;

type ModRow = {
  readonly file: string;
  readonly bundle: string;
  readonly hooks: string;
  readonly permissions: string | null;
};

const modOf = (row: ModRow): Mod => ({
  file: row.file,
  bundle: row.bundle,
  // Written only by writeMods, from a checked Mod.
  hooks: JSON.parse(row.hooks) as RegisteredHook[],
  permissions:
    row.permissions === null
      ? null
      : (JSON.parse(row.permissions) as ModsPermissions),
});

/**
 * The mods registered here, by file: at most MODS_MAX. Read afresh each time and never held in memory: a push
 * that lands a mod matches its own events against it before its transaction commits, and a copy that outlived a
 * rollback would judge pushes by rules nobody landed.
 */
const selectMods = (sql: SqlStorage): Mod[] =>
  sql
    .exec<ModRow>(
      "SELECT file, bundle, hooks, permissions FROM push_hook_mods ORDER BY file",
    )
    .toArray()
    .map(modOf);

/** The mod in `file`, or null. */
function selectMod(sql: SqlStorage, file: string): Mod | null {
  const row = sql
    .exec<ModRow>(
      "SELECT file, bundle, hooks, permissions FROM push_hook_mods WHERE file = ?",
      file,
    )
    .toArray()[0];
  return row === undefined ? null : modOf(row);
}

/** The stripped code of the mod in `file` (up to 128 KiB), read only to run it; null: there's none. */
const selectCode = (sql: SqlStorage, file: string): string | null =>
  sql
    .exec<{ code: string }>(
      "SELECT code FROM push_hook_mods WHERE file = ?",
      file,
    )
    .toArray()[0]?.code ?? null;

/** How the mod in `file` landed, or null when there's none. */
function selectLanding(
  sql: SqlStorage,
  file: string,
): (Landing & { readonly act: Acts.Val }) | null {
  const row = sql
    .exec<{ act: number; landing: string }>(
      "SELECT act, landing FROM push_hook_mods WHERE file = ?",
      file,
    )
    .toArray()[0];
  if (row === undefined) return null;
  return {
    // Written only by writeMods, from a typed value.
    ...(JSON.parse(row.landing) as Omit<Landing, "act">),
    act: ActsSql.select(sql, row.act),
  };
}

/**
 * What a log entry says of one mod. What it may do is what it gets, the default written out where the file
 * declares nothing (`declared` false), so an entry goes on saying it if the default changes. `starts`: the
 * agents its hooks name, each as it's written, or how an event picks one.
 */
function audited(m: Mod, landing: Omit<Landing, "act">): Audit.State {
  const starts = new Set(
    m.hooks.flatMap((h) =>
      h.start === undefined ? [] : [JSON.stringify(h.start)],
    ),
  );
  return {
    name: m.file,
    file: m.bundle,
    permissions: m.permissions ?? MODS_DEFAULT_PERMISSIONS,
    declared: m.permissions !== null,
    starts: [...starts].sort().map((s): unknown => JSON.parse(s)),
    commit: landing.new,
    pull: landing.pull,
  };
}

/**
 * Write the mods an update of the default branch leaves, in its transaction. A file the update didn't change
 * keeps its row whole: its code, when and how it landed, and so who answers for it. Each one added, changed or
 * taken out is in the audit log, by whoever landed that.
 */
const writeMods = (
  sql: SqlStorage,
  w: ModsWrite,
  landing: Landing,
  now: number,
): void =>
  AuditActs.byAct(sql, landing.act, now, (repoId) => {
    const { act, ...moved } = landing;
    const before = new Map(selectMods(sql).map((m) => [m.file, m]));
    const was = (m: Mod | undefined): Audit.State | null => {
      const landed = m === undefined ? null : selectLanding(sql, m.file);
      return m === undefined || landed === null ? null : audited(m, landed);
    };
    const entry = (had: Audit.State | null, has: Audit.State | null): void => {
      AuditSql.entry(sql, {
        what: "mods",
        who: null,
        on: { kind: "repository", id: repoId },
        before: had,
        after: has,
      });
    };
    for (const m of w.mods) {
      const had = before.get(m.file);
      before.delete(m.file);
      if (m.code === null) continue;
      const state = was(had);
      sql.exec(
        `INSERT OR REPLACE INTO push_hook_mods (file, bundle, hooks, permissions, act, landing, at, code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        m.file,
        m.bundle,
        JSON.stringify(m.hooks),
        m.permissions === null ? null : JSON.stringify(m.permissions),
        ActsSql.put(sql, act),
        JSON.stringify(moved),
        now,
        m.code,
      );
      entry(state, audited(m, moved));
    }
    for (const gone of before.values()) {
      const state = was(gone);
      sql.exec("DELETE FROM push_hook_mods WHERE file = ?", gone.file);
      entry(state, null);
    }
  });

/** Runs looked back over for each hook's last one (selectLastOutcomes). */
const LOOK_BACK = 100;

/** Each hook's last run's outcome, among the newest LOOK_BACK runs of every hook's. */
function selectLastOutcomes(sql: SqlStorage): ReadonlyMap<string, string> {
  const last = new Map<string, string>();
  for (const r of sql.exec<{ hook: string; outcome: string }>(
    "SELECT hook, outcome FROM push_hook_runs ORDER BY seq DESC LIMIT ?",
    LOOK_BACK,
  ))
    if (!last.has(r.hook)) last.set(r.hook, r.outcome);
  return last;
}

/**
 * Record `runs` (at most RUNS_PER_PUSH), and drop what falls past RUNS_MAX, all but the latest refusal of
 * each hook that's registered: in a busy repository that's how somebody sees, months on, that a mod has been worth
 * having. One that was taken out keeps none, since its words may quote the key it kept out.
 */
function insertRuns(
  sql: SqlStorage,
  agent: string,
  runs: readonly Run[],
  now: number,
): number[] {
  if (runs.length === 0) return [];
  const seqs: number[] = [];
  for (const r of runs.slice(0, RUNS_PER_PUSH))
    seqs.push(
      sql
        .exec<{ seq: number }>(
          `INSERT INTO push_hook_runs (agent, ref, old, new, hook, event, outcome, message, ms, bundle, at, cause, draft)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq`,
          agent,
          r.ref,
          r.old,
          r.new,
          r.hook,
          r.event,
          r.outcome,
          r.message,
          r.ms,
          r.bundle,
          now,
          r.cause === undefined ? null : JSON.stringify(r.cause),
          r.draft === true ? 1 : 0,
        )
        .one().seq,
    );
  sql.exec(
    `DELETE FROM push_hook_runs WHERE seq <= (SELECT max(seq) FROM push_hook_runs) - ?
       AND NOT (outcome = 'refuse' AND seq = (
         SELECT max(r.seq) FROM push_hook_runs r WHERE r.hook = push_hook_runs.hook AND r.outcome = 'refuse')
         AND hook IN (SELECT json_extract(h.value, '$.name') FROM push_hook_mods m, json_each(m.hooks) h))`,
    RUNS_MAX,
  );
  return seqs;
}

/** How a run went, once it has ended. */
interface PushHooksFinished {
  readonly outcome: Run["outcome"];
  readonly message: string | null;
  readonly ms: number;
  /** It asked githost for a change. */
  readonly wrote: boolean;
}

/** A run's outcome; undefined: it isn't kept any more. */
function selectOutcome(sql: SqlStorage, seq: number): string | undefined {
  return sql
    .exec<{ outcome: string }>(
      "SELECT outcome FROM push_hook_runs WHERE seq = ?",
      seq,
    )
    .toArray()[0]?.outcome;
}

/** Whose run it is: the hook's name here; undefined: it isn't kept any more. */
const selectHook = (sql: SqlStorage, seq: number): string | undefined =>
  sql
    .exec<{ hook: string }>(
      "SELECT hook FROM push_hook_runs WHERE seq = ?",
      seq,
    )
    .toArray()[0]?.hook;

/** The version of its file a run that was waiting runs. */
function setRunBundle(sql: SqlStorage, seq: number, bundle: string): void {
  sql.exec("UPDATE push_hook_runs SET bundle = ? WHERE seq = ?", bundle, seq);
}

/** A run that was going has ended: on its row, and on its schedule's when it's that one's last. */
function finishRun(sql: SqlStorage, seq: number, r: PushHooksFinished): void {
  sql.exec(
    "UPDATE push_hook_runs SET outcome = ?, message = ?, ms = ?, wrote = ? WHERE seq = ?",
    r.outcome,
    r.message,
    r.ms,
    r.wrote ? 1 : 0,
    seq,
  );
  sql.exec(
    "UPDATE push_hook_schedules SET last_outcome = ? WHERE last_run = ?",
    r.outcome,
    seq,
  );
}

/**
 * Something a hook asked for couldn't be done, found after its run was recorded (its effects are
 * their own messages): the run becomes `threw`, its message saying so after what it logged.
 */
function failRun(sql: SqlStorage, seq: number, why: string): void {
  sql.exec(
    `UPDATE push_hook_runs SET
       message = substr(CASE WHEN message IS NULL THEN ?1 ELSE message || '; ' || ?1 END, 1, 2000),
       outcome = CASE WHEN outcome = 'pass' THEN 'threw' ELSE outcome END
     WHERE seq = ?2`,
    why,
    seq,
  );
}

/** What a hook said, added to its run without changing how it came out. */
function noteRun(sql: SqlStorage, seq: number, said: string): void {
  sql.exec(
    `UPDATE push_hook_runs SET
       message = substr(CASE WHEN message IS NULL THEN ?1 ELSE message || '; ' || ?1 END, 1, 2000)
     WHERE seq = ?2`,
    said,
    seq,
  );
}

/**
 * Something a hook asked for that wasn't done, put first on its run without changing how it came out:
 * a run that passed is listed as one, so its message must show this before a long log that's cut.
 */
function headRun(sql: SqlStorage, seq: number, said: string): void {
  sql.exec(
    `UPDATE push_hook_runs SET
       message = substr(CASE WHEN message IS NULL THEN ?1 ELSE ?1 || '; ' || message END, 1, 2000)
     WHERE seq = ?2`,
    said,
    seq,
  );
}

/**
 * A named agent's start that its directory or its owner's home refused, put first on the run as
 * headRun does, by name only: why is kept apart (`refused_why`), since it can tell of the agent's
 * state, and is shown only to a reader who could start that agent by hand (githost#680). A run
 * starts one agent at most, so the first refusal stays.
 */
function refuseStart(
  sql: SqlStorage,
  seq: number,
  agent: string,
  why: string,
): void {
  sql.exec(
    `UPDATE push_hook_runs SET
       message = substr(CASE WHEN message IS NULL THEN ?1 ELSE ?1 || '; ' || message END, 1, 2000),
       refused_agent = coalesce(refused_agent, ?2),
       refused_why = coalesce(refused_why, substr(?3, 1, 2000))
     WHERE seq = ?4`,
    `didn't start ${agent}`,
    agent,
    why,
    seq,
  );
}

/** One start: the hook's, for one of its runs. */
interface PushHooksStartRef {
  readonly hook: string;
  readonly run: number;
}

/** How many agents `hook` asked to start since `since`. */
function startsSince(sql: SqlStorage, hook: string, since: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM push_hook_starts WHERE hook = ? AND at >= ?",
      hook,
      since,
    )
    .one().n;
}

/** How many times `hook` asked an agent to look now in the hour before `now`. */
function wakesLately(sql: SqlStorage, hook: string, now: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM push_hook_wakes WHERE hook = ? AND at > ?",
      hook,
      now - HOUR_MS,
    )
    .one().n;
}

/** `hook`'s run asks `agents` to look now, in the transaction that tells them. Drops its past an hour. */
function insertWakes(
  sql: SqlStorage,
  hook: string,
  run: number,
  agents: readonly number[],
  now: number,
): void {
  sql.exec(
    "DELETE FROM push_hook_wakes WHERE hook = ? AND at <= ?",
    hook,
    now - HOUR_MS,
  );
  if (agents.length === 0) return;
  sql.exec(
    "INSERT INTO push_hook_wakes (hook, at, run, agent) SELECT ?, ?, ?, value FROM json_each(?)",
    hook,
    now,
    run,
    JSON.stringify(agents),
  );
}

/** A start asked for, and its `words` (JSON), in the transaction that records its run. Drops the hook's past a day. */
function insertStart(
  sql: SqlStorage,
  start: PushHooksStartRef & { readonly agent: string; readonly words: string },
  now: number,
): void {
  sql.exec(
    "DELETE FROM push_hook_starts WHERE hook = ? AND at < ?",
    start.hook,
    now - DAY_MS,
  );
  sql.exec(
    "INSERT INTO push_hook_starts (hook, run, agent, at, words) VALUES (?, ?, ?, ?, ?)",
    start.hook,
    start.run,
    start.agent,
    now,
    start.words,
  );
}

/** The agent a start picked from its event (a StartPick), once it's known: what its answer names. */
function setStartAgent(
  sql: SqlStorage,
  start: PushHooksStartRef,
  agent: string,
): void {
  sql.exec(
    "UPDATE push_hook_starts SET agent = ? WHERE hook = ? AND run = ?",
    agent,
    start.hook,
    start.run,
  );
}

/** The answer to run `run`'s start, taken once: what it asked the first time; undefined after, or for none. */
function answerStart(
  sql: SqlStorage,
  run: number,
  now: number,
):
  | (PushHooksStartRef & {
      readonly agent: string;
      readonly words: string | null;
    })
  | undefined {
  const asked = sql
    .exec<{ hook: string; run: number; agent: string; words: string | null }>(
      `SELECT hook, run, agent, words FROM push_hook_starts
       WHERE hook = (SELECT hook FROM push_hook_runs WHERE seq = ?) AND run = ? AND answered IS NULL`,
      run,
      run,
    )
    .toArray()[0];
  if (asked !== undefined)
    sql.exec(
      "UPDATE push_hook_starts SET answered = ?, words = NULL WHERE hook = ? AND run = ?",
      now,
      asked.hook,
      run,
    );
  return asked;
}

/**
 * What a hook's hour is counted by, past its time, whichever hook's: one no mod has anymore
 * drops none of its own. At most a day of starts and an hour of wakes for each.
 */
function dropStale(sql: SqlStorage, now: number): void {
  sql.exec("DELETE FROM push_hook_starts WHERE at < ?", now - DAY_MS);
  sql.exec("DELETE FROM push_hook_wakes WHERE at <= ?", now - HOUR_MS);
}

type RunDbRow = {
  readonly seq: number;
  readonly agent: string;
  readonly ref: string;
  readonly old: string;
  readonly new: string;
  readonly hook: string;
  readonly event: string;
  readonly outcome: string;
  readonly message: string | null;
  readonly ms: number;
  readonly bundle: string | null;
  readonly at: number;
  readonly cause: string | null;
  readonly wrote: number;
  readonly refused_agent: string | null;
  readonly refused_why: string | null;
};

const RUN_COLUMNS =
  "seq, agent, ref, old, new, hook, event, outcome, message, ms, bundle, at, cause, wrote, refused_agent, refused_why";

function runOf({
  cause,
  wrote,
  refused_agent: refusedAgent,
  refused_why: refusedWhy,
  ...r
}: RunDbRow): RunRow {
  // Written only by insertRuns and finishRun from typed runs.
  const outcome = r.outcome as Run["outcome"];
  return {
    ...r,
    ...(cause === null ? {} : { cause: JSON.parse(cause) as RunCause }),
    event: r.event as Run["event"],
    outcome,
    wrote: wrote === 1,
    startRefused: refusedAgent !== null,
    refusal:
      refusedAgent === null || refusedWhy === null
        ? null
        : { agent: refusedAgent, why: refusedWhy },
  };
}

/** Of the newest runs that stopped partway, how many are looked at for each hook's latest. */
const STOPPED_LOOK_BACK = 100;

/** Each hook's latest run that stopped partway, among the newest STOPPED_LOOK_BACK of them. */
function selectStopped(sql: SqlStorage, drafts: boolean): RunRow[] {
  const latest = new Map<string, RunRow>();
  for (const r of sql.exec<RunDbRow>(
    `SELECT ${RUN_COLUMNS} FROM push_hook_runs
     WHERE outcome = 'stopped' AND draft <= ? ORDER BY seq DESC LIMIT ?`,
    drafts ? 1 : 0,
    STOPPED_LOOK_BACK,
  ))
    if (!latest.has(r.hook)) latest.set(r.hook, runOf(r));
  return [...latest.values()];
}

/** How long a failed run is told of once its hook has run again. */
const FAILED_MS = 7 * DAY_MS;
/** Of a hook's newest failed runs, how many are looked at for one this reader may see. */
const FAILED_LOOK_BACK = 10;

/**
 * Each of the mods' hooks' latest run that failed, or didn't start its agent, within FAILED_MS and by the file as
 * it's registered now: one an edited file has had is no news of this one. Later runs don't end it. A hook hears more
 * than it acts on, so a run that ended well may only have had nothing to do. One indexed look a hook.
 */
function selectFailed(
  sql: SqlStorage,
  mods: readonly Mod[],
  drafts: boolean,
  now: number,
): RunRow[] {
  return mods
    .flatMap((m) => m.hooks.map((h) => ({ h, bundle: m.bundle })))
    .flatMap(({ h, bundle }) => {
      const row = sql
        .exec<RunDbRow & { readonly draft: number }>(
          `SELECT ${RUN_COLUMNS}, draft FROM push_hook_runs
         WHERE hook = ?
           AND (outcome IN ('threw', 'cut', 'timeout') OR substr(message, 1, 12) = 'didn''t start')
         ORDER BY seq DESC LIMIT ?`,
          h.name,
          drafts ? 1 : FAILED_LOOK_BACK,
        )
        .toArray()
        .find((x) => drafts || x.draft === 0);
      if (
        row === undefined ||
        row.bundle !== bundle ||
        row.at < now - FAILED_MS
      )
        return [];
      const { draft: _, ...kept } = row;
      return [runOf(kept)];
    });
}

/** Each of the mods' hooks' latest refusal of a push, however old and by whichever version of its file. One indexed look a hook. */
function selectRefused(sql: SqlStorage, mods: readonly Mod[]): RunRow[] {
  return mods
    .flatMap((m) => m.hooks)
    .flatMap((h) =>
      sql
        .exec<RunDbRow>(
          `SELECT ${RUN_COLUMNS} FROM push_hook_runs
           WHERE hook = ? AND outcome = 'refuse' ORDER BY seq DESC LIMIT 1`,
          h.name,
        )
        .toArray()
        .map(runOf),
    );
}

/** Refusals listed for one mod. */
const REFUSALS_SHOWN = 20;
/** Refusals of one mod counted: past it, "more than". */
const REFUSALS_COUNTED = 1000;

/**
 * What one mod has refused: its latest REFUSALS_SHOWN, and how many among the newest RUNS_MAX runs, with when the oldest
 * of those was. The latest refusal of all is kept past them (insertRuns), so it's listed and not counted. By the refusals'
 * index, so what it reads grows with this mod's refusals and stops at REFUSALS_COUNTED.
 */
function selectRefusals(sql: SqlStorage, mod: Mod): Refusals {
  const oldest = sql
    .exec<{ seq: number; at: number }>(
      `SELECT seq, at FROM push_hook_runs
       WHERE seq > (SELECT max(seq) FROM push_hook_runs) - ? ORDER BY seq LIMIT 1`,
      RUNS_MAX,
    )
    .toArray()[0];
  const latest: RunRow[] = [];
  let count = 0;
  for (const h of mod.hooks) {
    latest.push(
      ...sql
        .exec<RunDbRow>(
          `SELECT ${RUN_COLUMNS} FROM push_hook_runs
           WHERE hook = ? AND outcome = 'refuse' ORDER BY seq DESC LIMIT ?`,
          h.name,
          REFUSALS_SHOWN,
        )
        .toArray()
        .map(runOf),
    );
    count += sql
      .exec<{ n: number }>(
        `SELECT count(*) AS n FROM (SELECT 1 FROM push_hook_runs
           WHERE hook = ? AND outcome = 'refuse' AND seq >= ? LIMIT ?)`,
        h.name,
        oldest?.seq ?? 0,
        REFUSALS_COUNTED + 1 - count,
      )
      .one().n;
  }
  return {
    latest: latest.toSorted((a, b) => b.seq - a.seq).slice(0, REFUSALS_SHOWN),
    count: Math.min(count, REFUSALS_COUNTED),
    more: count > REFUSALS_COUNTED,
    since: oldest?.at ?? null,
  };
}

/**
 * The newest runs, newest first: at most `limit` + 1 (the one more says there are more), older
 * than run `before` when given.
 */
function selectRuns(
  sql: SqlStorage,
  limit: number,
  before: number | null,
  drafts: boolean,
): RunRow[] {
  return sql
    .exec<RunDbRow>(
      `SELECT ${RUN_COLUMNS}
       FROM push_hook_runs WHERE seq < ? AND draft <= ? ORDER BY seq DESC LIMIT ?`,
      before ?? Number.MAX_SAFE_INTEGER,
      drafts ? 1 : 0,
      Math.max(1, Math.min(RUNS_PAGE_MAX, limit)) + 1,
    )
    .toArray()
    .map(runOf);
}

function dayOf(now: number): number {
  return Math.floor(now / DAY_MS);
}

/** Registrations today, the limit, and when the count starts again. */
function selectRegistering(sql: SqlStorage, now: number): Registering {
  const day = dayOf(now);
  const count =
    sql
      .exec<{
        count: number;
      }>("SELECT count FROM push_hook_registering WHERE day = ?", day)
      .toArray()[0]?.count ?? 0;
  return { count, limit: REGISTERING_PER_DAY, resets: (day + 1) * DAY_MS };
}

/** Count `n` files registered today, in the caller's transaction; keeps a week. */
function countRegistering(sql: SqlStorage, n: number, now: number): void {
  const day = dayOf(now);
  sql.exec(
    `INSERT INTO push_hook_registering (day, count) VALUES (?, ?)
     ON CONFLICT (day) DO UPDATE SET count = count + excluded.count`,
    day,
    n,
  );
  sql.exec("DELETE FROM push_hook_registering WHERE day < ?", day - 7);
}

/**
 * Count `code` (its digest) as tried today, in the caller's transaction: false past TRIED_PER_DAY others, and
 * then nothing is counted. The same file tried again is no new isolate. Keeps today's.
 */
function countTried(sql: SqlStorage, code: string, now: number): boolean {
  const day = dayOf(now);
  const { had, n } = sql
    .exec<{ had: number; n: number }>(
      "SELECT coalesce(sum(code = ?), 0) AS had, count(*) AS n FROM push_hook_tried WHERE day = ?",
      code,
      day,
    )
    .one();
  if (had > 0) return true;
  if (n >= TRIED_PER_DAY) return false;
  sql.exec("INSERT INTO push_hook_tried (day, code) VALUES (?, ?)", day, code);
  if (n === 0) sql.exec("DELETE FROM push_hook_tried WHERE day < ?", day);
  return true;
}

/** How many things `hook` asked for about `cause` today and yesterday (UTC). */
function selectSpent(
  sql: SqlStorage,
  cause: string,
  hook: string,
  now: number,
): number {
  return (
    sql
      .exec<{ n: number | null }>(
        "SELECT sum(effects) AS n FROM push_hook_spent WHERE day IN (?, ?) AND cause = ? AND hook = ?",
        dayOf(now),
        dayOf(now) - 1,
        cause,
        hook,
      )
      .one().n ?? 0
  );
}

/** Add to it, in the transaction that queues them. Drops what's before yesterday. */
function addSpent(
  sql: SqlStorage,
  cause: string,
  hook: string,
  effects: number,
  now: number,
): void {
  sql.exec(
    `INSERT INTO push_hook_spent (day, cause, hook, effects) VALUES (?, ?, ?, ?)
     ON CONFLICT (day, cause, hook) DO UPDATE SET effects = effects + excluded.effects`,
    dayOf(now),
    cause,
    hook,
    effects,
  );
  sql.exec("DELETE FROM push_hook_spent WHERE day < ?", dayOf(now) - 1);
}

/** One schedule hook's row: when it's next due, and its last run. */
interface PushHooksPlanned {
  readonly hook: string;
  readonly every: Schedule["every"];
  readonly at: string;
  readonly due: number;
  readonly last_due: number | null;
  readonly last_run: number | null;
  readonly last_at: number | null;
  readonly last_outcome: string | null;
}

/** Every schedule hook, earliest due first: a whole table of at most MAX_MATCHERS rows. */
function selectSchedules(sql: SqlStorage): PushHooksPlanned[] {
  return sql
    .exec<PushHooksPlanned & Record<string, string | number | null>>(
      "SELECT hook, every, at, due, last_due, last_run, last_at, last_outcome FROM push_hook_schedules",
    )
    .toArray()
    .toSorted((a, b) =>
      a.due === b.due ? (a.hook < b.hook ? -1 : 1) : a.due - b.due,
    );
}

function insertSchedule(
  sql: SqlStorage,
  hook: string,
  schedule: Schedule,
  due: number,
): void {
  sql.exec(
    "INSERT INTO push_hook_schedules (hook, every, at, due) VALUES (?, ?, ?, ?)",
    hook,
    schedule.every,
    schedule.at,
    due,
  );
}

function deleteSchedule(sql: SqlStorage, hook: string): void {
  sql.exec("DELETE FROM push_hook_schedules WHERE hook = ?", hook);
}

function setScheduleDue(sql: SqlStorage, hook: string, due: number): void {
  sql.exec("UPDATE push_hook_schedules SET due = ? WHERE hook = ?", due, hook);
}

/** A schedule hook's last run: the time it was due, and how it went. */
function setScheduleRun(
  sql: SqlStorage,
  hook: string,
  last: {
    readonly due: number;
    readonly run: number;
    readonly at: number;
    readonly outcome: Run["outcome"];
  },
): void {
  sql.exec(
    `UPDATE push_hook_schedules SET last_due = ?, last_run = ?, last_at = ?, last_outcome = ?
     WHERE hook = ?`,
    last.due,
    last.run,
    last.at,
    last.outcome,
    hook,
  );
}

export type { PushHooksFinished as Finished };
export {
  finishRun,
  selectHook,
  selectOutcome,
  selectStopped,
  selectFailed,
  selectRefused,
  selectRefusals,
  setRunBundle,
  selectSchedules,
  insertSchedule,
  deleteSchedule,
  setScheduleDue,
  setScheduleRun,
  answerStart,
  insertStart,
  insertWakes,
  wakesLately,
  setStartAgent,
  noteRun,
  headRun,
  refuseStart,
  startsSince,
  countRegistering,
  countTried,
  addSpent,
  dropStale,
  selectSpent,
  failRun,
  insertRuns,
  selectLastOutcomes,
  selectCode,
  pushhooksMigrations as migrations,
  RUNS_PAGE_MAX,
  selectLanding,
  selectRegistering,
  selectMod,
  selectMods,
  selectRuns,
  writeMods,
};
