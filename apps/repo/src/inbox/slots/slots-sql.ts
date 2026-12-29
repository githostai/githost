// The slots aspect's table (slots). Only this module writes them; mutes and wake call
// these functions. Every statement is synchronous, so a caller composes them in one transaction.
import { READY_FOR_YOU } from "@githost/github-shapes/notifications";
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0007 from "../../../migrations/slots/0007-tables.sql";
import migration0008 from "../../../migrations/slots/0008-no-lease.sql";
import migration0009 from "../../../migrations/slots/0009-unheard.sql";
import migration0010 from "../../../migrations/slots/0010-asks.sql";
import migration0011 from "../../../migrations/slots/0011-fewer-indexes.sql";
import migration0012 from "../../../migrations/slots/0012-asks-filled.sql";
import migration0013 from "../../../migrations/slots/0013-written-at.sql";
import migration0014 from "../../../migrations/slots/0014-assigned-read.sql";
import migration0015 from "../../../migrations/slots/0015-newest-asked.sql";
import migration0016 from "../../../migrations/slots/0016-answered-at.sql";
import migration0017 from "../../../migrations/slots/0017-lane.sql";
import type * as Inbound from "@githost/lib/inbound";
import type { Migration } from "@githost/lib/migrate";
import { scopeTerm } from "../inbox-scope.ts";
import type * as Inbox from "../inbox.ts";
import { isInt, isObject, isStr } from "../../tenant/tenant-parse.ts";
import { parseText } from "../inbox-json.ts";

const slotsMigrations: readonly Migration[] = [
  { aspect: "slots", version: 7, name: "tables", sql: migration0007 },
  { aspect: "slots", version: 8, name: "no-lease", sql: migration0008 },
  { aspect: "slots", version: 9, name: "unheard", sql: migration0009 },
  { aspect: "slots", version: 10, name: "asks", sql: migration0010 },
  { aspect: "slots", version: 11, name: "fewer-indexes", sql: migration0011 },
  { aspect: "slots", version: 12, name: "asks-filled", sql: migration0012 },
  { aspect: "slots", version: 13, name: "written-at", sql: migration0013 },
  { aspect: "slots", version: 14, name: "assigned-read", sql: migration0014 },
  { aspect: "slots", version: 15, name: "newest-asked", sql: migration0015 },
  { aspect: "slots", version: 16, name: "answered-at", sql: migration0016 },
  { aspect: "slots", version: 17, name: "lane", sql: migration0017 },
];

/**
 * An unacknowledged line's lane (slots/0017), which slots_unacked begins with: the agent's now, waiting for
 * a turn something else starts (only others asked for it, asks-sql.ts), or already read. The triggers
 * in asks/0002 keep it.
 */
const LANE = { now: 0, waits: 1, read: 2 } as const;
type Lane = (typeof LANE)["now" | "waits"];

/**
 * What fired and isn't acknowledged in one lane, bound first, oldest first as it stands: read through its partial index (slots-unacked/0001) and driven
 * from it (CROSS JOIN fixes the order; `+` keeps the thread's flags from choosing a threads index),
 * so a read's rows follow what may go: the lines of other lanes, and the threads kept for months, are never
 * walked.
 */
const UNACKED =
  " FROM slots s INDEXED BY slots_unacked CROSS JOIN threads th ON th.key = s.key" +
  " WHERE s.lane = ? AND s.fired IS NOT NULL AND (s.delivered IS NULL OR s.delivered != s.fired)" +
  " AND +th.unread = 1 AND +th.done = 0";

/** facet → [value, version, tag]. In `now` the tag is the reason that set it; in `seen`, "w" (the state before the first change told) or "r" (read). What an ask is read from says whose act set it, last (asks.ts asks). */
type Held = Record<string, [string, number, string, by?: number]>;

function heldOf(text: string): Held {
  const v = parseText(text);
  const out: Held = {};
  if (!isObject(v)) return out;
  for (const [k, x] of Object.entries(v)) {
    if (!Array.isArray(x)) continue;
    const list: readonly unknown[] = x;
    const [value, version, tag, by] = list;
    if (isStr(value) && isInt(version) && isStr(tag))
      out[k] = isInt(by) ? [value, version, tag, by] : [value, version, tag];
  }
  return out;
}

type SlotRow = {
  readonly key: string;
  readonly repo: string | null;
  readonly subject: string;
  readonly reason: string;
  readonly seen: string;
  readonly now: string;
  readonly actor: string | null;
  readonly by: string;
  readonly watch: string | null;
  readonly retiredMentionId: number | null;
  /** When it was written, where a retired agent hadn't heard it and it was passed on from it. */
  readonly retiredMentionAt: number | null;
  readonly admin: number;
  readonly firstAt: number | null;
  readonly due: number | null;
  readonly attempts: number;
  readonly at: number;
  /** The ring it last fired at was acknowledged (1), so whoever took it has heard it. */
  readonly heard: number;
  readonly reach: string | null;
  readonly asked: string | null;
  /** The newest version Done put away (slots/asks.ts), 0 for none. */
  readonly askDone: number;
  readonly ask: string | null;
  /** When it was last asked; null for no ask. */
  readonly askAt: number | null;
  /** When the owner wrote under this one message; null for none. */
  readonly answeredAt: number | null;
};

const COLUMNS =
  "key, repo, subject, reason, seen_facets AS seen, now_facets AS now, actor, by, watch, " +
  "retired_mention_id AS retiredMentionId, retired_mention_at AS retiredMentionAt, admin, first_at AS firstAt, due, attempts, at, " +
  "(fired IS NOT NULL AND delivered IS NOT NULL AND delivered = fired) AS heard, reach, asked, ask_done AS askDone, ask, ask_at AS askAt, answered_at AS answeredAt";

/**
 * What's ready on the slot (slots/asks.ts askOf), set beside the facets it's read from, as a SET term
 * (with its leading comma) and its arguments: the kind and since when. Undefined is no change, and
 * names neither column, since naming one writes slots_ask's entry again.
 */
function askSet(
  ask: Inbox.AskKind | null | undefined,
  t: number,
): { readonly sql: string; readonly args: (string | number | null)[] } {
  return ask === undefined
    ? { sql: "", args: [] }
    : { sql: ", ask = ?, ask_at = ?", args: [ask, t] };
}

/** The ask to write: `next` where it differs from what the slot holds, else undefined (askSet). One asked again is written whole (deliverSlot). */
const askChange = (
  held: string | null,
  next: Inbox.AskKind | null,
): Inbox.AskKind | null | undefined => (next === held ? undefined : next);

function selectSlot(sql: SqlStorage, key: string): SlotRow | undefined {
  return sql
    .exec<SlotRow>("SELECT " + COLUMNS + " FROM slots WHERE key = ?", key)
    .toArray()[0];
}

/** The owner wrote under this message of `from`'s, first at `at`. */
function answer(sql: SqlStorage, key: string, from: number, at: number): void {
  sql.exec(
    "UPDATE slots SET answered_at = ? WHERE key = ? AND answered_at IS NULL AND json_extract(actor, '$.accountId') = ?",
    at,
    key,
    from,
  );
}

/** What a delivery writes into its slot. */
interface SlotWrite {
  readonly key: string;
  readonly repoId: number | null;
  readonly repo: string | null;
  readonly subject: string;
  readonly reason: string;
  readonly seen: Held;
  readonly now: Held;
  readonly actor: string | null;
  readonly by: readonly number[];
  readonly watch: string | null;
  readonly retiredMentionId: number | null;
  /** When it was written, where a retired agent hadn't heard it and it was passed on from it. */
  readonly retiredMentionAt: number | null;
  readonly admin: boolean;
  /** How the pending change asks to be heard. */
  readonly reach: Inbox.ReachChoice | null;
  /** The newest the agent's owner, or someone in its chain, addressed to it here (slots-ops.ts askedOf). */
  readonly asked: Inbound.WakeAsked | null;
  /** What's ready on it now (slots/asks.ts); undefined: unchanged, for a slot that's there. */
  readonly ask: Inbox.AskKind | null | undefined;
  /** When that was asked, where `ask` is written. */
  readonly askAt: number;
  /** Both null where nothing is to be told. */
  readonly firstAt: number | null;
  readonly due: number | null;
  readonly at: number;
  readonly updatedAt: number;
}

/** Its key says its repository, so a change never names `repo_id`: naming it would write its index again. */
function upsertSlot(sql: SqlStorage, w: SlotWrite): void {
  sql
    .exec(
      "INSERT INTO slots (key, repo_id, repo, subject, reason, seen_facets, now_facets, actor, by, watch, " +
        "retired_mention_id, retired_mention_at, admin, reach, asked, ask, ask_at, first_at, due, at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (key) DO UPDATE SET repo = excluded.repo, subject = excluded.subject, " +
        "reason = excluded.reason, seen_facets = excluded.seen_facets, now_facets = excluded.now_facets, actor = excluded.actor, " +
        "by = excluded.by, watch = excluded.watch, retired_mention_id = excluded.retired_mention_id, retired_mention_at = excluded.retired_mention_at, admin = excluded.admin, " +
        "reach = excluded.reach, asked = excluded.asked, " +
        // An ask keeps its place however much is said after it, and isn't written again until it's asked again.
        (w.ask === undefined
          ? ""
          : "ask = excluded.ask, ask_at = excluded.ask_at, ") +
        "first_at = excluded.first_at, due = excluded.due, held = 0, at = MAX(slots.at, excluded.at), updated_at = excluded.updated_at " +
        "RETURNING key",
      w.key,
      w.repoId,
      w.repo,
      w.subject,
      w.reason,
      JSON.stringify(w.seen),
      JSON.stringify(w.now),
      w.actor,
      JSON.stringify(w.by),
      w.watch,
      w.retiredMentionId,
      w.retiredMentionAt,
      w.admin ? 1 : 0,
      w.reach,
      w.asked === null ? null : JSON.stringify(w.asked),
      w.ask ?? null,
      w.askAt,
      w.firstAt,
      w.due,
      w.at,
      w.updatedAt,
    )
    .toArray();
}

/** What a slot keeps of its subject's words: its facets, those its line says, and its line. */
interface SlotWords {
  readonly seen: Held;
  readonly now: Held;
  readonly said: Held | null;
  readonly change: string | null;
  readonly repo: string | null;
  /** When to settle for them, where nothing pending does already; null leaves it. */
  readonly due: number | null;
  readonly ask: Inbox.AskKind | null | undefined;
  /** When that was asked, where `ask` is written. */
  readonly askAt: number;
}

/** The words as the line keeps them, for an edit to replace. */
function selectLine(
  sql: SqlStorage,
  key: string,
):
  | {
      readonly said: string | null;
      readonly change: string | null;
    }
  | undefined {
  return sql
    .exec<{
      said: string | null;
      change: string | null;
    }>("SELECT said_facets AS said, change FROM slots WHERE key = ?", key)
    .toArray()[0];
}

/** An edit or a delete of words the slot holds. */
function rewriteSlot(sql: SqlStorage, key: string, w: SlotWords): void {
  sql
    .exec(
      "UPDATE slots SET seen_facets = ?, now_facets = ?, said_facets = ?, change = ?, repo = ?, " +
        "due = COALESCE(due, ?), first_at = COALESCE(first_at, ?)" +
        askSet(w.ask, w.askAt).sql +
        " WHERE key = ? RETURNING key",
      JSON.stringify(w.seen),
      JSON.stringify(w.now),
      w.said === null ? null : JSON.stringify(w.said),
      w.change,
      w.repo,
      w.due,
      w.due,
      ...askSet(w.ask, w.askAt).args,
      key,
    )
    .toArray();
}

/** A stale event still says what the subject was before the changes already pending. */
function updateSeen(
  sql: SqlStorage,
  key: string,
  seen: Held,
  ask: Inbox.AskKind | null | undefined,
  t: number,
): void {
  const set = askSet(ask, t);
  sql
    .exec(
      "UPDATE slots SET seen_facets = ?" +
        set.sql +
        " WHERE key = ? RETURNING key",
      JSON.stringify(seen),
      ...set.args,
      key,
    )
    .toArray();
}

/**
 * Facets held with nothing to tell of them: what's pending stays as it is. With `subject`, an agent's step, the line is
 * about another one now or none, so what it said when it last rang goes too: a step's words stay no longer than it does.
 */
function quietSlot(
  sql: SqlStorage,
  key: string,
  subject: string | undefined,
  seen: Held,
  now: Held,
  ask: Inbox.AskKind | null | undefined,
  t: number,
): void {
  const set = askSet(ask, t);
  sql
    .exec(
      "UPDATE slots SET seen_facets = ?, now_facets = ?" +
        (subject === undefined ? "" : ", subject = ?, said_facets = ?") +
        set.sql +
        " WHERE key = ? RETURNING key",
      JSON.stringify(seen),
      JSON.stringify(now),
      ...(subject === undefined ? [] : [subject, JSON.stringify(now)]),
      ...set.args,
      key,
    )
    .toArray();
}

/** A look: `seen` and `now` as the look leaves them; closed (nothing pending) unless `open`. `askedAt` is when `ask` was asked, where that's before the look. */
function lookSlot(
  sql: SqlStorage,
  key: string,
  seen: Held,
  now: Held,
  t: number,
  open: boolean,
  ask: Inbox.AskKind | null | undefined,
  askedAt = t,
): void {
  const set = askSet(ask, askedAt);
  sql
    .exec(
      "UPDATE slots SET seen_facets = ?, now_facets = ?, updated_at = ?" +
        set.sql +
        (open
          ? ""
          : ", due = NULL, first_at = NULL, held = 0, by = '[]', watch = NULL, attempts = 0, reach = NULL") +
        " WHERE key = ? RETURNING key",
      JSON.stringify(seen),
      JSON.stringify(now),
      t,
      ...set.args,
      key,
    )
    .toArray();
}

/**
 * Reading a subject: `seen` moves to `now`, and nothing is pending. `ask` is what stands after it
 * (slots/asks.ts: a review request does, a mention doesn't); `done`, when it was put away (Done), is
 * the version only something newer is ready after.
 */
function readSlot(
  sql: SqlStorage,
  key: string,
  ask: Inbox.AskKind | null | undefined,
  done: number | null,
  t: number,
): void {
  const set = askSet(ask, t);
  sql
    .exec(
      "UPDATE slots SET seen_facets = now_facets, due = NULL, first_at = NULL, held = 0, by = '[]', watch = NULL, attempts = 0, reach = NULL" +
        set.sql +
        (done === null ? "" : ", ask_done = ?") +
        " WHERE key = ? RETURNING key",
      ...set.args,
      ...(done === null ? [] : [done]),
      key,
    )
    .toArray();
}

type DueRow = {
  readonly key: string;
  readonly repo: string | null;
  readonly actor: string | null;
  readonly admin: number;
  readonly attempts: number;
  readonly reason: string;
  readonly firstAt: number | null;
  /** The facets as its reader last saw them, and as they are. */
  readonly seen: string;
  readonly now: string;
};

/** The slots due by `t`, earliest first, at most `limit`. */
function dueSlots(sql: SqlStorage, t: number, limit: number): DueRow[] {
  return sql
    .exec<DueRow>(
      "SELECT key, repo, actor, admin, attempts, reason, first_at AS firstAt, seen_facets AS seen, now_facets AS now FROM slots WHERE due IS NOT NULL AND due <= ? ORDER BY due, key LIMIT ?",
      t,
      limit,
    )
    .toArray();
}

/**
 * Slots still settling after `t`, the soonest due first: none past `until`, and none put off because its repository
 * couldn't be checked or its reader can't read it yet.
 */
function settlingSlots(
  sql: SqlStorage,
  t: number,
  until: number,
  limit: number,
): DueRow[] {
  return sql
    .exec<DueRow>(
      "SELECT key, repo, actor, admin, attempts, reason, first_at AS firstAt, seen_facets AS seen, now_facets AS now FROM slots " +
        "WHERE due IS NOT NULL AND due > ? AND due <= ? AND attempts = 0 AND held = 0 ORDER BY due, key LIMIT ?",
      t,
      until,
      limit,
    )
    .toArray();
}

type UnheardRow = Pick<
  SlotRow,
  | "key"
  | "repo"
  | "subject"
  | "seen"
  | "now"
  | "actor"
  | "by"
  | "retiredMentionId"
  | "retiredMentionAt"
  | "reach"
> & {
  readonly repoId: number | null;
  readonly at: number;
  /** The key's bytes in hex: they compare as SQLite compares the key. */
  readonly keyBytes: string;
};

/** Where a walk of the unheard slots stands: the last one it passed. */
interface UnheardAfter {
  readonly at: number;
  readonly key: string;
}

/**
 * The slots past `after` holding something not yet heard, oldest first, at most `limit`. Each either
 * rang and isn't acknowledged or is still settling, so two indexes the slots have anyway find them:
 * slots_unacked has each lane in this order, and what's settling, a few minutes' worth and the lines held,
 * is put among them here. A line already read holds nothing unheard until it's settling again.
 */
function unheardSlots(
  sql: SqlStorage,
  after: UnheardAfter | undefined,
  limit: number,
): UnheardRow[] {
  const select =
    "SELECT key, repo_id AS repoId, repo, subject, seen_facets AS seen, now_facets AS now, actor, by, " +
    "retired_mention_id AS retiredMentionId, retired_mention_at AS retiredMentionAt, reach, at, hex(key) AS keyBytes FROM slots INDEXED BY ";
  const past = " AND seen_facets != now_facets AND (at, key) > (?, ?)";
  const from = [after?.at ?? -1, after?.key ?? ""] as const;
  const unacked = [LANE.now, LANE.waits].flatMap((lane) =>
    sql
      .exec<UnheardRow>(
        select +
          "slots_unacked WHERE lane = ? AND fired IS NOT NULL AND (delivered IS NULL OR delivered != fired)" +
          past +
          " ORDER BY at, key LIMIT ?",
        lane,
        ...from,
        limit,
      )
      .toArray(),
  );
  const settling = sql
    .exec<UnheardRow>(
      select +
        "slots_due WHERE due IS NOT NULL AND (fired IS NULL OR delivered = fired OR lane = ?)" +
        past,
      LANE.read,
      ...from,
    )
    .toArray();
  return [...unacked, ...settling].toSorted(byAge).slice(0, limit);
}

/** Where a line stands in slots_unacked's order: its newest event, then its key's bytes. */
type AgeOrder = {
  readonly at: number;
  readonly keyBytes: string;
};

/** Oldest first, and by key as SQLite orders it, so `after` never passes over a line. */
function byAge(a: AgeOrder, b: AgeOrder): number {
  if (a.at !== b.at) return a.at - b.at;
  if (a.keyBytes === b.keyBytes) return 0;
  return a.keyBytes < b.keyBytes ? -1 : 1;
}

/** The earliest pending deadline, or null. */
function nextDue(sql: SqlStorage): number | null {
  return sql
    .exec<{ t: number | null }>(
      "SELECT MIN(due) AS t FROM slots WHERE due IS NOT NULL",
    )
    .one().t;
}

/** The slot goes, and nothing is sent (unreadable, or muted). */
function dropSlot(sql: SqlStorage, key: string): void {
  sql.exec("DELETE FROM slots WHERE key = ? RETURNING key", key).toArray();
}

/** Every slot in one repository (muting it), but a watch's answer: that was asked for by name. Their keys. */
function dropRepoSlots(sql: SqlStorage, repoId: number): string[] {
  return sql
    .exec<{ key: string }>(
      "DELETE FROM slots WHERE repo_id = ? AND reason <> 'watch_done' RETURNING key",
      repoId,
    )
    .toArray()
    .map((r) => r.key);
}

/** The readability check failed: the slot waits until `due`, its attempt counted. */
function retrySlot(sql: SqlStorage, key: string, due: number): void {
  sql
    .exec(
      "UPDATE slots SET due = ?, attempts = attempts + 1 WHERE key = ? RETURNING key",
      due,
      key,
    )
    .toArray();
}

/** The account can't read it yet: asked again at `due`. */
function holdSlot(sql: SqlStorage, key: string, due: number): void {
  sql
    .exec(
      "UPDATE slots SET due = ?, held = 1 WHERE key = ? RETURNING key",
      due,
      key,
    )
    .toArray();
}

/**
 * One that had been told, whose repository the account can't read now: its ring is over, and it's asked
 * about again at `due`, held since `t`. What was seen and what's asked stay, so it says the same again.
 */
function holdAgain(sql: SqlStorage, key: string, due: number, t: number): void {
  sql
    .exec(
      "UPDATE slots SET due = ?, first_at = ?, held = 1, fired = NULL, change = NULL, wait_until = NULL WHERE key = ? RETURNING key",
      due,
      t,
      key,
    )
    .toArray();
}

/** How many slots but `key` are held, and how many of them in its repository (the caller bounds them). */
function countHeld(
  sql: SqlStorage,
  key: string,
): { readonly all: number; readonly here: number } {
  return sql
    .exec<{ all: number; here: number }>(
      "SELECT COUNT(*) AS 'all', COUNT(CASE WHEN h.repo_id = s.repo_id THEN 1 END) AS here " +
        "FROM slots h INDEXED BY slots_held, slots s WHERE h.held = 1 AND s.key = ? AND h.key != s.key",
      key,
    )
    .one();
}

const SETTLED =
  "due = NULL, first_at = NULL, held = 0, watch = NULL, attempts = 0, said_facets = now_facets, updated_at = ?";

/**
 * What a slot's line says: its facets as they last settled, not what has come since and is still
 * settling. A slot that last settled before slots-said/0001 says what it holds when nothing waits;
 * else only what was seen, so its acknowledgment repeats a change rather than losing one.
 */
const SAID =
  "COALESCE(said_facets, CASE WHEN due IS NULL THEN now_facets ELSE seen_facets END)";

/** Fired to nothing: no change, no ring, nothing for the channel. */
function settleNothing(sql: SqlStorage, key: string, t: number): void {
  sql
    .exec(
      "UPDATE slots SET " +
        SETTLED +
        ", by = '[]', reach = NULL, fired = NULL, change = NULL WHERE key = ? RETURNING key",
      t,
      key,
    )
    .toArray();
}

/** Fired into an unread thread without ringing: its change is the latest, its token unchanged. */
function settleFold(
  sql: SqlStorage,
  key: string,
  t: number,
  change: string,
): void {
  sql
    .exec(
      "UPDATE slots SET " +
        SETTLED +
        ", change = ? WHERE key = ? RETURNING key",
      t,
      change,
      key,
    )
    .toArray();
}

/**
 * Fired and rang: the ring and token the channel offers (`<rings>:<token>`). `listed`: it's for the
 * notifications alone, so the channel has nothing to deliver, and no take walks past it.
 */
function settleRing(
  sql: SqlStorage,
  key: string,
  t: number,
  token: string,
  change: string,
  listed: boolean,
): string {
  return sql
    .exec<{ fired: string }>(
      "UPDATE slots SET " +
        SETTLED +
        ", rings = rings + 1, fired = (rings + 1) || ':' || ?2, change = ?3" +
        // SETTLED's own is ?1.
        (listed ? ", delivered = (rings + 1) || ':' || ?2" : "") +
        " WHERE key = ?4 RETURNING fired",
      t,
      token,
      change,
      key,
    )
    .one().fired;
}

// ---- the agents' channel ----

/** Not kept back (waitSlot), and not in a session's hands already: bound to the lane, the time and Handed.names. */
const READY =
  UNACKED +
  " AND (s.wait_until IS NULL OR s.wait_until <= ?)" +
  " AND (s.key || char(9) || s.fired) NOT IN (SELECT value FROM json_each(?))";

type ReadyRow = {
  readonly key: string;
  readonly fired: string;
  readonly now: string;
  /** What its line says (SAID). */
  readonly said: string;
  readonly threadId: number;
  /** When its newest event rang it: it settled then, or a little after. */
  readonly updatedAt: number;
  /** The recipient reads its repository as a site administrator. */
  readonly admin: number;
  readonly reason: string;
  readonly reach: string | null;
  /** It waits for a turn something else starts. */
  readonly waits: number;
};

/**
 * One lane's ready slots within the scope, oldest first (by the slot's newest event), at most `limit`:
 * in slots_unacked's order, so nothing sorts. The caller reads the waiting ones only when they'd go.
 */
function readySlots(
  sql: SqlStorage,
  t: number,
  handed: readonly string[],
  limit: number,
  scope: Inbox.Scope | null,
  lane: Lane,
): ReadyRow[] {
  if (limit <= 0) return [];
  const scoped = scopeTerm(scope, "th");
  return sql
    .exec<ReadyRow>(
      "SELECT s.key, s.fired, s.now_facets AS now, " +
        SAID +
        " AS said, th.thread_id AS threadId, th.updated_at AS updatedAt, s.admin, th.reason, s.reach, " +
        "s.lane AS waits" +
        READY +
        " AND " +
        scoped.sql +
        " ORDER BY s.at, s.key LIMIT ?",
      lane,
      t,
      JSON.stringify(handed),
      ...scoped.args,
      limit,
    )
    .toArray();
}

/** How many of one lane are ready within the scope, counted to `most` at most: counting them all would read the whole backlog. */
function countReady(
  sql: SqlStorage,
  t: number,
  handed: readonly string[],
  scope: Inbox.Scope | null,
  lane: Lane,
  most: number,
): number {
  const scoped = scopeTerm(scope, "th");
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1" +
        READY +
        " AND " +
        scoped.sql +
        " LIMIT ?)",
      lane,
      t,
      JSON.stringify(handed),
      ...scoped.args,
      most,
    )
    .one().n;
}

/** The unheard lines only others asked for, that their budget hasn't been asked about: marked asked. Their keys. */
function askOutside(
  sql: SqlStorage,
  scope: Inbox.Scope | null,
): readonly string[] {
  const scoped = scopeTerm(scope, "th");
  return sql
    .exec<{ key: string }>(
      "UPDATE asks SET outside = 2 WHERE outside = 1 AND key IN (" +
        "SELECT a.key FROM asks a JOIN slots s ON s.key = a.key JOIN threads th ON th.key = a.key " +
        "WHERE a.outside = 1 AND s.fired IS NOT NULL AND (s.delivered IS NULL OR s.delivered != s.fired) " +
        "AND th.unread = 1 AND th.done = 0 AND " +
        scoped.sql +
        ") RETURNING key",
      ...scoped.args,
    )
    .toArray()
    .map((r) => r.key);
}

/** Of the lines `keys`, the messages, in no order. */
function messagesOf(sql: SqlStorage, keys: readonly string[]): WaitingRow[] {
  return sql
    .exec<WaitingRow>(
      WAITING +
        " FROM json_each(?) k CROSS JOIN slots s ON s.key = k.value CROSS JOIN threads th ON th.key = s.key" +
        " WHERE th.reason = 'message'",
      JSON.stringify(keys),
    )
    .toArray();
}

/** The held messages `said` names, by who wrote each and when: found by its time, so what else is held isn't read. */
function heldMessages(
  sql: SqlStorage,
  said: readonly Inbound.WakeAsked[],
): readonly string[] {
  return sql
    .exec<{ key: string }>(
      "SELECT s.key FROM json_each(?) m CROSS JOIN slots s INDEXED BY slots_unacked CROSS JOIN threads th ON th.key = s.key " +
        "WHERE s.lane = ? AND s.at = json_extract(m.value, '$.at') AND s.fired IS NOT NULL " +
        "AND (s.delivered IS NULL OR s.delivered != s.fired) AND th.reason = 'message' " +
        "AND json_extract(th.actor, '$.accountId') = json_extract(m.value, '$.by')",
      JSON.stringify(said),
      LANE.waits,
    )
    .toArray()
    .map((r) => r.key);
}

/** Keep the line back until `until`. */
function waitSlot(sql: SqlStorage, key: string, until: number): void {
  sql
    .exec(
      "UPDATE slots SET wait_until = ? WHERE key = ? RETURNING key",
      until,
      key,
    )
    .toArray();
}

type HeardRow = {
  readonly key: string;
  readonly reason: string;
  readonly repoId: number | null;
  readonly fired: string | null;
  readonly delivered: string | null;
  /** What its line says (SAID), and what the slot holds. */
  readonly said: string;
  readonly seen: string;
  readonly now: string;
  readonly by: string;
  readonly reach: string | null;
  readonly due: number | null;
  readonly firstAt: number | null;
  readonly subject: string;
  readonly askDone: number;
  readonly ask: string | null;
};

/** The most of a lane's unacknowledged lines an acknowledgment looks among. */
const UNACKED_MAX = 1_000;
/** How many of a lane it looks at first: two deliveries' worth, where a delivery's lines nearly always are. */
const UNACKED_FIRST = 40;

interface Ring {
  readonly key: string;
  readonly fired: string;
}

/**
 * The unacknowledged lines among `named` (how many a delivery named), lane by lane in the order they're
 * handed over, and those read since the newest first; it stops once it has them all.
 */
function findUnacked(
  sql: SqlStorage,
  named: number,
  isNamed: (r: Ring) => boolean,
): readonly Ring[] {
  const found: Ring[] = [];
  for (const lane of [LANE.now, LANE.waits, LANE.read]) {
    const down = lane === LANE.read ? " DESC" : "";
    for (const limit of [UNACKED_FIRST, UNACKED_MAX]) {
      const rings = sql
        .exec<{ key: string; fired: string }>(
          "SELECT key, fired FROM slots INDEXED BY slots_unacked WHERE lane = ? AND fired IS NOT NULL " +
            `AND (delivered IS NULL OR delivered != fired) ORDER BY at${down}, key${down} LIMIT ?`,
          lane,
          limit,
        )
        .toArray();
      const here = rings.filter(isNamed);
      if (found.length + here.length >= named) return [...found, ...here];
      if (rings.length < limit || limit === UNACKED_MAX) {
        found.push(...here);
        break;
      }
    }
  }
  return found;
}

/** The slots under `prefix` that one account rang and that wait to be handed over or acknowledged: their keys. */
function waitingFrom(
  sql: SqlStorage,
  prefix: string,
  accountId: number,
): readonly string[] {
  return sql
    .exec<{ key: string }>(
      "SELECT key FROM (SELECT key, actor FROM slots INDEXED BY slots_due WHERE due IS NOT NULL " +
        "UNION SELECT key, actor FROM slots INDEXED BY slots_unacked WHERE fired IS NOT NULL " +
        "AND (delivered IS NULL OR delivered != fired)) " +
        "WHERE key > ? AND key < ? AND json_extract(actor, '$.accountId') = ?",
      prefix,
      prefix + "\uffff",
      accountId,
    )
    .toArray()
    .map((r) => r.key);
}

/** A line a delivery carried, as it stands at its acknowledgment; undefined out of the scope. */
function selectHeard(
  sql: SqlStorage,
  key: string,
  scope: Inbox.Scope | null,
): HeardRow | undefined {
  const scoped = scopeTerm(scope);
  return sql
    .exec<HeardRow>(
      "SELECT key, reason, repo_id AS repoId, fired, delivered, " +
        SAID +
        " AS said, seen_facets AS seen, now_facets AS now, by, reach, due, first_at AS firstAt, subject, ask_done AS askDone, ask " +
        "FROM slots WHERE key = ? AND " +
        scoped.sql,
      key,
      ...scoped.args,
    )
    .toArray()[0];
}

/** The agent took the line in: all that its acknowledgment changes, in one write. */
function hearSlot(
  sql: SqlStorage,
  key: string,
  to: Pick<
    HeardRow,
    "delivered" | "seen" | "by" | "reach" | "due" | "firstAt"
  > & { readonly ask: Inbox.AskKind | null | undefined; readonly t: number },
): void {
  const set = askSet(to.ask, to.t);
  sql
    .exec(
      "UPDATE slots SET delivered = ?, seen_facets = ?, by = ?, reach = ?, due = ?, first_at = ?" +
        set.sql +
        " WHERE key = ? RETURNING key",
      to.delivered,
      to.seen,
      to.by,
      to.reach,
      to.due,
      to.firstAt,
      ...set.args,
      key,
    )
    .toArray();
}

/** A live ask as its index holds it: enough to say where it comes, with no slot read. */
type AskAt = {
  readonly key: string;
  readonly repoId: number | null;
  readonly at: number;
};

/** One kind's live asks, the newest asked first, newer than `since` when given: at most `limit` entries of slots_ask. */
function newestAsks(
  sql: SqlStorage,
  q: {
    readonly kind: Inbox.AskKind;
    readonly since: number | null;
    readonly limit: number;
  },
): AskAt[] {
  return sql
    .exec<AskAt>(
      "SELECT key, repo_id AS repoId, ask_at AS at FROM slots INDEXED BY slots_ask WHERE ask = ?" +
        (q.since === null ? "" : " AND ask_at > ?") +
        " ORDER BY ask_at DESC LIMIT ?",
      q.kind,
      ...(q.since === null ? [] : [q.since]),
      q.limit,
    )
    .toArray();
}

type AskRow = {
  readonly key: string;
  readonly repo: string | null;
  readonly subject: string;
  readonly reason: string;
  readonly seen: string;
  readonly now: string;
  readonly at: number;
  /** Its owner has read it: 0 while its thread is unread, or before it has one. */
  readonly read: number;
};

/** What a live ask says, by its key; undefined where its reader can't see it yet (held), or the scope doesn't reach it. */
function selectAsk(
  sql: SqlStorage,
  on: AskAt,
  scope: Inbox.Scope | null,
): (AskRow & { readonly threadId: number | null }) | undefined {
  const scoped = scopeTerm(scope, "s", on.repoId);
  return sql
    .exec<AskRow & { readonly threadId: number | null }>(
      "SELECT s.key, s.repo, s.subject, s.reason, s.seen_facets AS seen, s.now_facets AS now, s.ask_at AS at, " +
        "ifnull(t.unread = 0, 0) AS read, t.thread_id AS threadId FROM slots s LEFT JOIN threads t ON t.key = s.key " +
        "WHERE s.key = ? AND s.held = 0 AND " +
        scoped.sql,
      on.key,
      ...scoped.args,
    )
    .toArray()[0];
}

/**
 * Open issues and pull requests assigned to the owner with something unread that asks nothing of them, of the `looked`
 * threads moved last: a read of threads_list, and a thread and a slot for each. `assignment`: with those whose
 * assignment itself is unread, for a list that leaves that kind out.
 */
function unreadAssigned(
  sql: SqlStorage,
  q: { readonly looked: number; readonly assignment: boolean },
  scope: Inbox.Scope | null,
): (AskAt & AskRow)[] {
  const scoped = scopeTerm(scope, "s");
  return sql
    .exec<AskAt & AskRow>(
      "SELECT s.key, s.repo_id AS repoId, s.repo, s.subject, s.reason, s.seen_facets AS seen, s.now_facets AS now, " +
        "s.at, 0 AS read FROM (SELECT key, unread FROM threads INDEXED BY threads_list WHERE done = 0 " +
        "ORDER BY updated_at DESC LIMIT ?) t CROSS JOIN slots s ON s.key = t.key " +
        "WHERE t.unread = 1 AND s.held = 0 AND s.repo_id IS NOT NULL AND (s.ask IS NULL" +
        (q.assignment ? " OR s.ask = 'assigned'" : "") +
        ") AND json_extract(s.now_facets, '$.assigned[0]') = '1' " +
        "AND ifnull(json_extract(s.now_facets, '$.state[0]'), 'open') NOT IN ('closed', 'merged') AND " +
        scoped.sql,
      q.looked,
      ...scoped.args,
    )
    .toArray();
}

/** A slot, as what was asked there is read from it. */
type AskedRow = {
  readonly seen: string;
  readonly now: string;
  readonly ask: string | null;
  /** When `ask` last changed: since when it stands, or when it was over. */
  readonly askAt: number | null;
};

/** What one subject's row holds, by its key, where the scope lets it be seen. One row. */
function selectAsked(
  sql: SqlStorage,
  key: string,
  repoId: number,
  scope: Inbox.Scope | null,
): AskedRow | undefined {
  const scoped = scopeTerm(scope, "", repoId);
  return sql
    .exec<AskedRow>(
      "SELECT seen_facets AS seen, now_facets AS now, ask, ask_at AS askAt FROM slots WHERE key = ? AND held = 0 AND " +
        scoped.sql,
      key,
      ...scoped.args,
    )
    .toArray()[0];
}

/** When the first line kept back (waitSlot) may go, or null. */
function nextWaitEnd(sql: SqlStorage, t: number): number | null {
  return (
    sql
      .exec<{ u: number }>(
        "SELECT wait_until AS u FROM slots INDEXED BY slots_wait WHERE wait_until > ? AND fired IS NOT NULL " +
          "AND (delivered IS NULL OR delivered != fired) ORDER BY wait_until LIMIT 1",
        t,
      )
      .toArray()[0]?.u ?? null
  );
}

type WaitingRow = {
  readonly actor: string | null;
  readonly by: string;
  readonly reason: string;
  readonly repoId: number | null;
  readonly subject: string;
  readonly seen: string;
  readonly now: string;
  readonly asked: string | null;
  /**
   * When its newest event happened (`at`, which only an event moves; a look or a lease doesn't): a
   * later one is something the last wake didn't name.
   */
  readonly newestAt: number;
};

const WAITING =
  "SELECT th.actor, s.by, th.reason, s.repo_id AS repoId, s.subject, s.seen_facets AS seen, " +
  "s.now_facets AS now, s.asked, s.at AS newestAt";

/** A pull request the agent opened has merged, and it hasn't heard: the merge came to it as its author. */
const MERGED =
  "(json_extract(s.now_facets, '$.state[0]') = 'merged' AND json_extract(s.now_facets, '$.state[2]') = 'state_change' " +
  "AND json_extract(s.seen_facets, '$.state[0]') IS NOT 'merged')";

/**
 * What waits unacked in the channel (in a session's hands or not), oldest first: the wake's causes. A line whose
 * every part was only sent waits for the agent's next pause, so it's no cause, and neither is one
 * the agent's token wouldn't let it take. With `merges`, a merge of its own pull request is one too (githost#1039).
 */
function waitingSlots(
  sql: SqlStorage,
  limit: number,
  scope: Inbox.Scope | null,
  merges = false,
): WaitingRow[] {
  const scoped = scopeTerm(scope, "th");
  return sql
    .exec<WaitingRow>(
      WAITING +
        UNACKED +
        " AND (s.reach IS NULL OR s.reach != 'send') " +
        // Only what's ready for the agent wakes it, or a comment that asks it to look now, told with
        // something it's only in: that alone waits for its next turn (githost#96).
        "AND (s.reach = 'now' OR th.reason IN (SELECT value FROM json_each(?))" +
        (merges ? " OR " + MERGED : "") +
        ") AND " +
        scoped.sql +
        " ORDER BY s.at, s.key LIMIT ?",
      LANE.now,
      JSON.stringify(READY_FOR_YOU),
      ...scoped.args,
      limit,
    )
    .toArray();
}

/** Retention's page: at most `limit` slots past `after`, by key. `due` says whether something waits. */
function pageSlots(
  sql: SqlStorage,
  after: string,
  limit: number,
): {
  readonly key: string;
  readonly due: number | null;
  readonly updatedAt: number;
}[] {
  return sql
    .exec<{ key: string; due: number | null; updatedAt: number }>(
      "SELECT key, due, updated_at AS updatedAt FROM slots WHERE key > ? ORDER BY key LIMIT ?",
      after,
      limit,
    )
    .toArray();
}

/** A slot that waits for its owner, and its thread where it has one that's not put away. */
type WaitingSlot = SlotRow & { readonly threadId: number | null };

/**
 * Of the `limit` slots after `after`, by key, those that wait for their owner: something is asked, it's still settling, or
 * its thread is unread. `walked`: how many it looked at; `last`: the last of them, where there may be more.
 */
function pageWaiting(
  sql: SqlStorage,
  after: string,
  limit: number,
): {
  readonly waiting: readonly WaitingSlot[];
  readonly walked: number;
  readonly last: string | undefined;
} {
  const rows = pageSlots(sql, after, limit);
  const waiting = rows.flatMap(({ key }) => {
    const slot = selectSlot(sql, key);
    if (slot === undefined) return [];
    const thread = sql
      .exec<{ id: number; unread: number }>(
        "SELECT thread_id AS id, unread FROM threads WHERE key = ? AND done = 0",
        key,
      )
      .toArray()[0];
    return slot.ask !== null || slot.due !== null || thread?.unread === 1
      ? [{ ...slot, threadId: thread?.id ?? null }]
      : [];
  });
  return {
    waiting,
    walked: rows.length,
    last: rows.length === limit ? rows.at(-1)?.key : undefined,
  };
}

/** The slots go: past retention, with nothing due. */
function dropSlots(sql: SqlStorage, keys: readonly string[]): void {
  sql
    .exec(
      "DELETE FROM slots WHERE key IN (SELECT value FROM json_each(?)) RETURNING key",
      JSON.stringify(keys),
    )
    .toArray();
}

/**
 * Of the newest `limit` slots from key `first` to key `last`, those not read yet, whether or not they've rung:
 * their keys.
 */
function unreadBetween(
  sql: SqlStorage,
  first: string,
  last: string,
  limit: number,
): string[] {
  return sql
    .exec<{ readonly key: string }>(
      "SELECT s.key FROM (SELECT key FROM slots WHERE key BETWEEN ? AND ? ORDER BY key DESC LIMIT ?) s " +
        "LEFT JOIN threads t ON t.key = s.key WHERE t.key IS NULL OR (t.unread = 1 AND t.done = 0)",
      first,
      last,
      limit,
    )
    .toArray()
    .map((r) => r.key);
}

export type {
  Lane,
  AskAt,
  HeardRow,
  DueRow,
  Held,
  ReadyRow,
  AskRow,
  SlotRow,
  SlotWrite,
  UnheardAfter,
  UnheardRow,
  WaitingRow,
};

export {
  answer,
  askOutside,
  messagesOf,
  heldMessages,
  dropSlots as dropAll,
  pageSlots as page,
  pageWaiting,
  countHeld,
  countReady,
  LANE,
  dropRepoSlots as dropRepo,
  dropSlot as drop,
  dueSlots as due,
  settlingSlots as settling,
  holdSlot as hold,
  holdAgain,
  hearSlot as hear,
  findUnacked,
  selectHeard,
  askChange,
  newestAsks,
  selectAsk,
  heldOf,
  lookSlot as look,
  nextDue,
  nextWaitEnd,
  readSlot as read,
  readySlots as ready,
  selectAsked,
  quietSlot as quiet,
  rewriteSlot as rewrite,
  selectLine,
  retrySlot as retry,
  selectSlot as select,
  settleFold,
  settleNothing,
  settleRing,
  slotsMigrations as migrations,
  unheardSlots as unheard,
  unreadAssigned,
  unreadBetween,
  updateSeen,
  upsertSlot as upsert,
  waitSlot as wait,
  waitingFrom,
  waitingSlots as waiting,
};
