// The threads aspect's tables (threads, seen, marks): the notification list. Only this module writes
// them; slots (a ring, a fold, a look, an ack) and push (presence) call these functions rather than
// writing the rows. A thread's change and a message's text are its slot's, read by a join.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0006 from "../../../migrations/threads/0006-tables.sql";
import migration0007 from "../../../migrations/threads/0007-written-at.sql";
import migration0008 from "../../../migrations/threads/0008-wrote-to.sql";
import type { Migration } from "@githost/lib/migrate";
import { READY_FOR_YOU } from "@githost/github-shapes/notifications";
import { scopeTerm } from "../inbox-scope.ts";
import {
  actorOf,
  netChangeOf,
  parseText,
  reachOf,
  repoRefOf,
  stored,
  subjectOf,
  watchMatchOf,
} from "../inbox-json.ts";
import type { Role } from "../../repo/actions.ts";
import { isAskKind } from "../inbox.ts";
import type * as Inbox from "../inbox.ts";

const threadsMigrations: readonly Migration[] = [
  { aspect: "threads", version: 6, name: "tables", sql: migration0006 },
  { aspect: "threads", version: 7, name: "written-at", sql: migration0007 },
  { aspect: "threads", version: 8, name: "wrote-to", sql: migration0008 },
];

/** The most the unread count counts (countUnread): past it, the header's label says "9+". */
const UNREAD_MOST = 10;

/** How long an event is remembered as seen: far past any queue's retries. */
const SEEN_MS = 7 * 86_400_000;

/** The reasons GitHub's `participating` keeps. */
const PARTICIPATING: readonly string[] = [
  "author",
  "comment",
  "mention",
  "review_requested",
  "assign",
  "state_change",
  "team_mention",
  "delegated",
];

type ThreadRow = {
  readonly threadId: number;
  readonly repo: string | null;
  readonly subject: string;
  readonly reason: string;
  readonly unread: number;
  readonly updatedAt: number;
  readonly lastReadAt: number | null;
  readonly actor: string | null;
  readonly relation: string | null;
  readonly role: string | null;
  readonly retiredMentionId: number | null;
  readonly retiredMentionAt: number | null;
  readonly watch: string | null;
  readonly reach: string | null;
  readonly change: string | null;
  readonly text: string | null;
  readonly waits: number;
  readonly asks: string | null;
  readonly askedAt: number | null;
  readonly awaitedBy: number | null;
};

// A thread's change is its slot's (null once read); a thread with no repository shows its slot's
// message, which a read keeps.
/**
 * A review asked for that isn't its reader's to give now: its slot says a review was asked (its `review`
 * facet) and holds no ask, since the pull request waits on its author, or they gave it, or it was
 * withdrawn or closed (asks.ts). 0 where it has no slot, or the slot doesn't say.
 */
const WAITS =
  "(t.reason = 'review_requested' AND s.ask IS NULL AND json_extract(s.now_facets, '$.review') IS NOT NULL)";

/**
 * Something happened where they're assigned, and the assignment asks nothing now: they've read it or made it
 * themselves, or its issue closed. Its reason is still `assign`, which is how soon an agent hears of it, so this
 * says only what isn't listed as ready.
 */
const ONLY_ASSIGNED = "(t.reason = 'assign' AND s.ask IS NULL)";

/**
 * Whose question still waits on the owner's answer, by account id, where that's what's asked: whoever the thread says did
 * something last, where theirs is among those behind (asks.ts BEHIND), or else the newest's (its `answer` facet, as
 * asks.ts reads it); null where nobody's does, or it was asked before slots kept who.
 */
const AWAITED_BY =
  "CASE WHEN s.ask = 'mention' AND json_extract(s.now_facets, '$.answer[0]') <> '' THEN " +
  "COALESCE(json_extract(s.now_facets, '$.\"answer:' || json_extract(t.actor, '$.accountId') || '\"[3]'), json_extract(s.now_facets, '$.answer[3]')) END";

/** A thread's columns, and its slot's, without the FROM. */
const SELECTED =
  "t.thread_id AS threadId, t.repo, t.subject, t.reason, t.unread, t.updated_at AS updatedAt, " +
  "t.last_read_at AS lastReadAt, t.actor, t.relation, t.role, t.retired_mention_id AS retiredMentionId, t.retired_mention_at AS retiredMentionAt, t.watch, " +
  "s.reach, s.change, CASE WHEN t.repo_id IS NULL THEN json_extract(s.now_facets, '$.message[0]') END AS text, " +
  WAITS +
  " AS waits, s.ask AS asks, s.ask_at AS askedAt, " +
  AWAITED_BY +
  " AS awaitedBy ";

const COLUMNS = SELECTED + "FROM threads t LEFT JOIN slots s ON s.key = t.key";

/**
 * How many threads one page of the list walks, at most, for each it may show: a filter few threads
 * match (unread, a reason, a repository) passes over the rest, and a page stops after this many
 * whatever it found, its `next` going on from there.
 */
const WALKED_EACH = 2;

/**
 * However small the page, it may walk this many threads: what's ready, say, is seldom among the newest,
 * and a page of two shouldn't come back empty for a thread a little further on.
 */
const WALKED_LEAST = 200;

const RELATIONS: readonly Inbox.Relation[] = [
  "person",
  "tree",
  "teammate",
  "reader",
];
const ROLES: readonly Role[] = ["read", "triage", "write", "maintain", "admin"];

/** A stored relation, or null for none (or one this version doesn't know). */
const relationOf = (v: string | null): Inbox.Relation | null =>
  RELATIONS.find((r) => r === v) ?? null;
const roleOf = (v: string | null): Role | null =>
  ROLES.find((r) => r === v) ?? null;

/** How a line asked to be heard, as a thread says it: only watched (`list`) is no choice of anyone's. */
function choiceOf(stored: string | null): Inbox.Thread["reach"] {
  const reach = reachOf(stored);
  return reach === undefined || reach === "list" ? null : reach;
}

/** A row as the contract answers it; undefined when its stored JSON doesn't read. */
function threadOf(r: ThreadRow): Inbox.Thread | undefined {
  const subject = subjectOf(parseText(r.subject));
  if (subject === undefined) return undefined;
  const unread = r.unread !== 0;
  const actor = stored(r.actor, actorOf) ?? null;
  return {
    threadId: r.threadId,
    repo: stored(r.repo, repoRefOf) ?? null,
    subject,
    reason: r.reason,
    unread,
    updatedAt: r.updatedAt,
    lastReadAt: r.lastReadAt,
    actor,
    relation: relationOf(r.relation),
    role: roleOf(r.role),
    retiredMentionId: r.retiredMentionId,
    ...(r.retiredMentionAt === null
      ? {}
      : { retiredMentionAt: r.retiredMentionAt }),
    watch: stored(r.watch, watchMatchOf) ?? null,
    reach: unread ? choiceOf(r.reach) : null,
    change: unread ? (stored(r.change, netChangeOf) ?? null) : null,
    text: typeof r.text === "string" ? r.text : null,
    ...(r.waits === 0 ? {} : { waits: true }),
    ...(r.asks !== null && isAskKind(r.asks)
      ? { asks: r.asks, askedAt: r.askedAt ?? r.updatedAt }
      : {}),
    ...(r.awaitedBy !== null && r.awaitedBy === actor?.accountId
      ? { answerAwaited: true }
      : {}),
  };
}

const keep = (t: Inbox.Thread | undefined): t is Inbox.Thread =>
  t !== undefined;

// ---- seen ----

/** Whether the event came in the last week; one older, not yet forgotten, counts as new. */
function seenHas(sql: SqlStorage, event: string, now: number): boolean {
  return (
    sql
      .exec<{ event: string }>(
        "SELECT event FROM seen WHERE event = ? AND at >= ?",
        event,
        now - SEEN_MS,
      )
      .toArray().length > 0
  );
}

/**
 * How many events older than a week each one remembered forgets: more than one, so what's past a week
 * goes faster than new ones come, and few, so a delivery after a quiet spell costs what any does.
 */
const SEEN_FORGOTTEN_EACH = 2;

/** Remember the event, and forget the oldest of those older than a week, a few at a time. */
function seenAdd(sql: SqlStorage, event: string, now: number): void {
  sql
    .exec(
      "INSERT INTO seen (event, at) VALUES (?, ?) ON CONFLICT (event) DO UPDATE SET at = excluded.at WHERE seen.at < excluded.at RETURNING event",
      event,
      now,
    )
    .toArray();
  sql
    .exec(
      "DELETE FROM seen WHERE event IN (SELECT event FROM seen INDEXED BY seen_at WHERE at < ? LIMIT ?) RETURNING event",
      now - SEEN_MS,
      SEEN_FORGOTTEN_EACH,
    )
    .toArray();
}

// ---- a thread's rows, for slots ----

type ThreadState = {
  readonly threadId: number;
  readonly unread: number;
  readonly done: number;
  readonly watch: string | null;
  readonly reason: string;
  readonly repoId: number | null;
  readonly subject: string;
};

function selectThreadByKey(
  sql: SqlStorage,
  key: string,
): ThreadState | undefined {
  return sql
    .exec<ThreadState>(
      "SELECT thread_id AS threadId, unread, done, watch, reason, repo_id AS repoId, subject " +
        "FROM threads WHERE key = ?",
      key,
    )
    .toArray()[0];
}

/** An unread thread by key, and when it last changed; undefined where it's read, done or gone. */
function selectStanding(
  sql: SqlStorage,
  key: string,
): { readonly threadId: number; readonly updatedAt: number } | undefined {
  return sql
    .exec<{ threadId: number; updatedAt: number }>(
      "SELECT thread_id AS threadId, updated_at AS updatedAt FROM threads WHERE key = ? AND unread = 1 AND done = 0",
      key,
    )
    .toArray()[0];
}

/** Whether a thread was read, and when it last was: for a message, what its sender may ask. */
function selectReadByKey(
  sql: SqlStorage,
  key: string,
): { readonly unread: number; readonly lastReadAt: number | null } | undefined {
  return sql
    .exec<{ unread: number; lastReadAt: number | null }>(
      "SELECT unread, last_read_at AS lastReadAt FROM threads WHERE key = ?",
      key,
    )
    .toArray()[0];
}

function selectThreadById(
  sql: SqlStorage,
  threadId: number,
): (ThreadState & { readonly key: string }) | undefined {
  return sql
    .exec<ThreadState & { readonly key: string }>(
      "SELECT thread_id AS threadId, key, unread, done, watch, reason, repo_id AS repoId, subject " +
        "FROM threads WHERE thread_id = ?",
      threadId,
    )
    .toArray()[0];
}

/** What a ring or a fold writes. */
interface ThreadWrite {
  readonly key: string;
  readonly repo: Inbox.RepoRef | null;
  readonly subject: Inbox.Subject;
  readonly reason: string;
  readonly at: number;
  readonly actor: Inbox.ActorRef | null;
  /** Who's asking, as the turn read it (null: not an agent's line, or no actor). */
  readonly relation: Inbox.Relation | null;
  readonly role: Role | null;
  readonly retiredMentionId: number | null;
  /** When it was written, where a retired agent hadn't heard it and it was passed on from it. */
  readonly retiredMentionAt: number | null;
  readonly watch: Inbox.WatchMatch | null;
}

const json = (v: unknown): string | null =>
  v === null ? null : JSON.stringify(v);

/** The slot rang: its thread is unread again, with the newest reason. Its id. */
function ringThread(sql: SqlStorage, w: ThreadWrite): number {
  return sql
    .exec<{ threadId: number }>(
      "INSERT INTO threads (key, repo_id, repo, subject, reason, unread, done, updated_at, actor, relation, role, retired_mention_id, retired_mention_at, watch) " +
        "VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (key) DO UPDATE SET subject = excluded.subject, reason = excluded.reason, unread = 1, done = 0, " +
        "actor = excluded.actor, relation = excluded.relation, role = excluded.role, retired_mention_id = excluded.retired_mention_id, retired_mention_at = excluded.retired_mention_at, watch = excluded.watch, " +
        "updated_at = MAX(threads.updated_at, excluded.updated_at) " +
        "RETURNING thread_id AS threadId",
      w.key,
      w.repo?.repoId ?? null,
      json(w.repo),
      JSON.stringify(w.subject),
      w.reason,
      w.at,
      json(w.actor),
      w.relation,
      w.role,
      w.retiredMentionId,
      w.retiredMentionAt,
      json(w.watch),
    )
    .one().threadId;
}

/** A change folded into an unread thread: it keeps its time and reason. */
function foldThread(sql: SqlStorage, w: ThreadWrite): void {
  sql
    .exec(
      "UPDATE threads SET subject = ?, actor = ?, relation = ?, role = ?, retired_mention_id = ?, retired_mention_at = ?, watch = ? WHERE key = ? RETURNING thread_id",
      JSON.stringify(w.subject),
      json(w.actor),
      w.relation,
      w.role,
      w.retiredMentionId,
      w.retiredMentionAt,
      json(w.watch),
      w.key,
    )
    .toArray();
}

/** An account notice is its own thread, keyed by its event: once written, a resend changes nothing. */
function insertNotice(
  sql: SqlStorage,
  w: ThreadWrite,
  unread: boolean,
): number | undefined {
  return sql
    .exec<{ threadId: number }>(
      "INSERT INTO threads (key, repo_id, repo, subject, reason, unread, done, updated_at, actor, retired_mention_id, watch) " +
        "VALUES (?, NULL, NULL, ?, ?, ?, 0, ?, ?, ?, NULL) ON CONFLICT (key) DO NOTHING " +
        "RETURNING thread_id AS threadId",
      w.key,
      JSON.stringify(w.subject),
      w.reason,
      unread ? 1 : 0,
      w.at,
      json(w.actor),
      w.retiredMentionId,
    )
    .toArray()[0]?.threadId;
}

/**
 * The account's own notices still unread (GET /ready: an incident, an agent stopped, a budget spent; not a
 * change of what they may do, `access`, where nothing went wrong),
 * at most `limit`, in no order: read by threads_unread's account entries (repo_id null), which hold
 * only what's unread, so the caller orders the few it gets in memory.
 */
function unreadNotices(
  sql: SqlStorage,
  q: { readonly since: number | null; readonly limit: number },
  scope: Inbox.Scope | null,
): {
  readonly key: string;
  readonly subject: string;
  readonly reason: string;
  readonly at: number;
}[] {
  const scoped = scopeTerm(scope);
  return sql
    .exec<{ key: string; subject: string; reason: string; at: number }>(
      "SELECT key, subject, reason, updated_at AS at FROM threads INDEXED BY threads_unread " +
        "WHERE repo_id IS NULL AND unread = 1 AND done = 0 AND key >= 'account|' AND key < 'account}' AND reason <> 'access'" +
        (q.since === null ? "" : " AND updated_at > ?") +
        " AND " +
        scoped.sql +
        " LIMIT ?",
      ...(q.since === null ? [] : [q.since]),
      ...scoped.args,
      q.limit,
    )
    .toArray();
}

/** The most actors a folded notice keeps by id: past it, it counts on, naming no more. */
const FOLDED_KEPT = 200;

/**
 * An account notice that shares its cause with others (its subject's `id`, an incident): one thread
 * for them all, unread again with each new one that's news (`unread`). Its title counts the distinct actors it has folded:
 * the notice's own title for one, `many`'s with `{n}` for more ("23 of your agents stopped at once"),
 * linking `many`'s page. One cause, one line (program#393 journey 6). Its thread, or undefined.
 */
function foldNotice(
  sql: SqlStorage,
  w: ThreadWrite,
  unread: boolean,
): number | undefined {
  const held = sql
    .exec<{ subject: string }>(
      "SELECT subject FROM threads WHERE key = ?",
      w.key,
    )
    .toArray()[0];
  const before = held === undefined ? [] : (foldedOf(held.subject) ?? []);
  const actor = w.actor?.accountId;
  const folded =
    actor === undefined || before.includes(actor)
      ? before
      : [...before, actor].slice(-FOLDED_KEPT);
  const many = w.subject.many;
  const n = folded.length;
  const subject: Inbox.Subject =
    n > 1 && many !== undefined
      ? {
          ...w.subject,
          title: many.title.replaceAll("{n}", String(n)),
          url: many.url,
          folded,
        }
      : { ...w.subject, folded };
  return sql
    .exec<{ threadId: number }>(
      "INSERT INTO threads (key, repo_id, repo, subject, reason, unread, done, updated_at, actor, retired_mention_id, watch) " +
        "VALUES (?1, NULL, NULL, ?2, ?3, ?7, 0, ?4, ?5, ?6, NULL) ON CONFLICT (key) DO UPDATE SET " +
        "subject = excluded.subject, unread = max(unread, excluded.unread), done = min(done, 1 - excluded.unread), updated_at = MAX(threads.updated_at, excluded.updated_at), actor = excluded.actor " +
        "RETURNING thread_id AS threadId",
      w.key,
      JSON.stringify(subject),
      w.reason,
      w.at,
      json(w.actor),
      w.retiredMentionId,
      unread ? 1 : 0,
    )
    .toArray()[0]?.threadId;
}

/**
 * A folded notice is over: its line, if it has one, takes `title` and `url` (no count: what
 * was over is the cause, not how many it reached) and is read, so it no longer counts as gone wrong
 * (unreadNotices) but still says, where it's listed, what became of it. One marked done stays done.
 * With an `actor`, it's over for that one: the line counts one fewer, as unread as it was, and only
 * the last one it counts settles it. Its thread, or undefined when nothing changed.
 */
function settleNotice(
  sql: SqlStorage,
  w: {
    readonly key: string;
    readonly title: string;
    readonly url: string;
    readonly at: number;
    readonly actor: number | undefined;
  },
): number | undefined {
  if (w.actor !== undefined) {
    const held = sql
      .exec<{ subject: string; many: string | null }>(
        "SELECT subject, subject ->> '$.many.title' AS many FROM threads WHERE key = ?",
        w.key,
      )
      .toArray()[0];
    const folded = held === undefined ? undefined : foldedOf(held.subject);
    if (held === undefined || folded?.includes(w.actor) !== true)
      return undefined;
    const left = folded.filter((id) => id !== w.actor);
    if (left.length > 0)
      return sql
        .exec<{ threadId: number }>(
          "UPDATE threads SET subject = json_set(subject, '$.title', ?, '$.folded', json(?)) WHERE key = ? " +
            "RETURNING thread_id AS threadId",
          (held.many ?? w.title).replaceAll("{n}", String(left.length)),
          JSON.stringify(left),
          w.key,
        )
        .toArray()[0]?.threadId;
  }
  return sql
    .exec<{ threadId: number }>(
      "UPDATE threads SET subject = json_remove(json_set(subject, '$.title', ?, '$.url', ?, '$.folded', json('[]')), '$.many'), " +
        "unread = 0, updated_at = MAX(updated_at, ?) WHERE key = ? RETURNING thread_id AS threadId",
      w.title,
      w.url,
      w.at,
      w.key,
    )
    .toArray()[0]?.threadId;
}

/** The actors a stored subject has folded; undefined when it has none or doesn't read. */
function foldedOf(subject: string): readonly number[] | undefined {
  let v: unknown;
  try {
    v = JSON.parse(subject);
  } catch {
    return undefined;
  }
  const folded: unknown =
    typeof v === "object" && v !== null ? Reflect.get(v, "folded") : undefined;
  return Array.isArray(folded) && folded.every((x) => Number.isSafeInteger(x))
    ? folded.filter((x): x is number => typeof x === "number")
    : undefined;
}

/** Net nothing settled: an unread thread from an earlier ring says what's no longer so. */
function withdrawThread(sql: SqlStorage, key: string): void {
  sql
    .exec(
      "UPDATE threads SET unread = 0 WHERE key = ? AND unread = 1 RETURNING thread_id",
      key,
    )
    .toArray();
}

/** The subjects behind `keys` were read (a look, an ack, a page view): their threads are read. */
/**
 * What an ended session read is unread again (githost#279: slots-ops.ts putBackEnded). Its
 * last_read_at stays: when that session read it.
 */
function unreadKey(sql: SqlStorage, key: string): number | undefined {
  return sql
    .exec<{ at: number }>(
      "UPDATE threads SET unread = 1 WHERE key = ? AND unread = 0 AND done = 0 RETURNING updated_at AS at",
      key,
    )
    .toArray()[0]?.at;
}

function readKeys(sql: SqlStorage, keys: readonly string[], now: number): void {
  for (const key of keys)
    sql
      .exec(
        "UPDATE threads SET unread = 0, last_read_at = ? WHERE key = ? AND unread = 1 AND done = 0 RETURNING thread_id",
        now,
        key,
      )
      .toArray();
}

/**
 * The unread messages from `from` sent by `at` that a session was handed and acknowledged, or that were
 * there by `shownAt` for the page that showed them, among the newest `limit` unread threads with no repository: their keys.
 */
function selectShownFrom(
  sql: SqlStorage,
  { from, at, shownAt }: Inbox.AnsweredBody,
  limit: number,
): string[] {
  return sql
    .exec<{ readonly key: string }>(
      "SELECT t.key FROM (SELECT key, subject, actor, updated_at FROM threads INDEXED BY threads_unread " +
        "WHERE repo_id IS NULL AND unread = 1 AND done = 0 ORDER BY thread_id DESC LIMIT ?) t " +
        "JOIN slots s ON s.key = t.key WHERE json_extract(t.subject, '$.type') = 'Message' " +
        "AND json_extract(t.actor, '$.accountId') = ? AND t.updated_at <= ? AND (s.delivered IS NOT NULL OR t.updated_at <= ?)",
      limit,
      from,
      at,
      shownAt ?? 0,
    )
    .toArray()
    .map((r) => r.key);
}

/** The owner wrote to an agent, on a page drawn at `shownAt` or, null, where nobody knows. Told late, or twice, it takes nothing back. */
function putWroteTo(
  sql: SqlStorage,
  agentId: number,
  at: number,
  shownAt: number | null,
): void {
  if (shownAt === null)
    sql.exec(
      "INSERT INTO wrote_to (agent_id, at) VALUES (?, ?) " +
        "ON CONFLICT (agent_id) DO UPDATE SET at = MAX(COALESCE(at, 0), excluded.at)",
      agentId,
      at,
    );
  else
    sql.exec(
      "INSERT INTO wrote_to (agent_id, shown_at, shown_wrote_at) VALUES (?, ?, ?) ON CONFLICT (agent_id) DO UPDATE SET " +
        "shown_at = MAX(COALESCE(shown_at, 0), excluded.shown_at), " +
        "shown_wrote_at = MAX(COALESCE(shown_wrote_at, 0), excluded.shown_wrote_at)",
      agentId,
      shownAt,
      at,
    );
}

type WroteTo = {
  readonly shownAt: number | null;
  readonly shownWroteAt: number | null;
  readonly at: number | null;
};

const selectWroteTo = (sql: SqlStorage, agentId: number): WroteTo | undefined =>
  sql
    .exec<WroteTo>(
      "SELECT shown_at AS shownAt, shown_wrote_at AS shownWroteAt, at FROM wrote_to WHERE agent_id = ?",
      agentId,
    )
    .toArray()[0];

/** `key`, where it's an unread thread whose newest word is `from`'s: one read by key. */
function selectUnreadFrom(
  sql: SqlStorage,
  key: string,
  from: number,
): string | undefined {
  return sql
    .exec<{ readonly key: string }>(
      "SELECT key FROM threads WHERE key = ? AND unread = 1 AND done = 0 " +
        "AND json_extract(actor, '$.accountId') = ?",
      key,
      from,
    )
    .toArray()[0]?.key;
}

// ---- the routes ----

/**
 * The list: unread unless `all`, newest first, a page after `cursor`. Done threads never. `next`
 * follows the page's last row read, so a row left out (a subject no longer understood) never ends
 * the list early.
 */
function listThreads(
  sql: SqlStorage,
  q: Inbox.ThreadsQuery,
  after: { readonly updatedAt: number; readonly threadId: number } | null,
  scope: Inbox.Scope | null,
): Inbox.ThreadsAnswer {
  const scoped = scopeTerm(scope, "t");
  const where = ["t.done = 0", scoped.sql];
  const args: (string | number)[] = [...scoped.args];
  // What's ready is what's unread and what still waits on its reader though they've read it (asks.ts).
  if (!q.all)
    where.push(
      q.ready === true ? "(t.unread = 1 OR s.ask IS NOT NULL)" : "t.unread = 1",
    );
  if (q.participating) {
    where.push("t.reason IN (SELECT value FROM json_each(?))");
    args.push(JSON.stringify(PARTICIPATING));
  }
  if (q.since !== null) {
    where.push("t.updated_at >= ?");
    args.push(q.since);
  }
  if (q.before !== null) {
    where.push("t.updated_at < ?");
    args.push(q.before);
  }
  if (q.repoId !== null) {
    where.push("t.repo_id = ?");
    args.push(q.repoId);
  }
  if (q.reason !== undefined) {
    where.push("t.reason = ?");
    args.push(q.reason);
  }
  if (q.ready === true) {
    where.push(
      "t.reason <> 'message' AND " +
        "(t.reason = 'account' OR s.ask IS NOT NULL OR t.reason IN (SELECT value FROM json_each(?))) AND NOT " +
        WAITS +
        " AND NOT " +
        ONLY_ASSIGNED,
    );
    args.push(JSON.stringify(READY_FOR_YOU));
  }
  if (q.place === "repository") where.push("t.repo_id IS NOT NULL");
  if (q.place === "account") where.push("t.repo_id IS NULL");
  // Where the walk starts: past the cursor, and past what a numbered page skips.
  const bounds: string[] = [];
  const boundArgs: number[] = [];
  if (after !== null) {
    where.push("(t.updated_at, t.thread_id) < (?, ?)");
    args.push(after.updatedAt, after.threadId);
    bounds.push("(updated_at, thread_id) < (?, ?)");
    boundArgs.push(after.updatedAt, after.threadId);
  }
  if (q.skip !== undefined && q.skip > 0) {
    // The last thread skipped is found without its slot, and the page goes on from it: an OFFSET on
    // the page itself would join every thread it passes over.
    const passed = sql
      .exec<{ updatedAt: number; threadId: number }>(
        "SELECT t.updated_at AS updatedAt, t.thread_id AS threadId FROM threads t " +
          // What's ready is said by its slot, too.
          (q.ready === true ? "LEFT JOIN slots s ON s.key = t.key " : "") +
          "WHERE " +
          where.join(" AND ") +
          " ORDER BY t.updated_at DESC, t.thread_id DESC LIMIT 1 OFFSET ?",
        ...args,
        q.skip - 1,
      )
      .toArray()[0];
    if (passed === undefined) return { threads: [], next: null };
    bounds.push("(updated_at, thread_id) < (?, ?)");
    boundArgs.push(passed.updatedAt, passed.threadId);
  }
  // The walk: the threads past the cursor, newest first, at most `walk`. The filters keep what the
  // page shows of them.
  const walk = Math.max(WALKED_EACH * q.limit, WALKED_LEAST);
  const bound = bounds.length === 0 ? "" : " AND " + bounds.join(" AND ");
  const rows = sql
    .exec<ThreadRow>(
      "SELECT " +
        SELECTED +
        "FROM (SELECT * FROM threads INDEXED BY threads_list WHERE done = 0" +
        bound +
        " ORDER BY updated_at DESC, thread_id DESC LIMIT ?) t LEFT JOIN slots s ON s.key = t.key WHERE " +
        where.join(" AND ") +
        " LIMIT ?",
      ...boundArgs,
      walk,
      ...args,
      q.limit,
    )
    .toArray()
    .toSorted(newestFirst);
  const last = rows.at(-1);
  if (rows.length === q.limit && last !== undefined)
    return { threads: rows.map(threadOf).filter(keep), next: cursorOf(last) };
  // A short page: the walk ended there, or went as far as it may, and the list goes on after it.
  const end = sql
    .exec<{ updatedAt: number; threadId: number }>(
      "SELECT updated_at AS updatedAt, thread_id AS threadId FROM threads INDEXED BY threads_list WHERE done = 0" +
        bound +
        " ORDER BY updated_at DESC, thread_id DESC LIMIT 1 OFFSET ?",
      ...boundArgs,
      walk - 1,
    )
    .toArray()[0];
  return {
    threads: rows.map(threadOf).filter(keep),
    next: end === undefined ? null : cursorOf(end),
  };
}

/** A list's cursor at a thread: the page after it starts past it. */
function cursorOf(t: {
  readonly updatedAt: number;
  readonly threadId: number;
}): string {
  return String(t.updatedAt) + "." + String(t.threadId);
}

/** The list's order, newest first: threads_list's, kept after the filters. */
function newestFirst(
  a: { readonly updatedAt: number; readonly threadId: number },
  b: { readonly updatedAt: number; readonly threadId: number },
): number {
  if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
  return b.threadId - a.threadId;
}

/** One thread, not done, within the scope. */
function getThread(
  sql: SqlStorage,
  threadId: number,
  scope: Inbox.Scope | null,
): Inbox.Thread | undefined {
  const scoped = scopeTerm(scope, "t");
  const r = sql
    .exec<ThreadRow>(
      "SELECT " +
        COLUMNS +
        " WHERE t.thread_id = ? AND t.done = 0 AND " +
        scoped.sql,
      threadId,
      ...scoped.args,
    )
    .toArray()[0];
  return r === undefined ? undefined : threadOf(r);
}

/** The thread a slot key names, for the agents' channel. */
function getThreadByKey(
  sql: SqlStorage,
  key: string,
): Inbox.Thread | undefined {
  const r = sql
    .exec<ThreadRow>("SELECT " + COLUMNS + " WHERE t.key = ?", key)
    .toArray()[0];
  return r === undefined ? undefined : threadOf(r);
}

/**
 * The unread open threads, counted to at most UNREAD_MOST: the header shows only a dot, and its
 * label says "9+" past that, so every signed-in page's chrome reads at most 10 rows for it however
 * many there are.
 */
function countUnread(sql: SqlStorage, scope: Inbox.Scope | null): number {
  const scoped = scopeTerm(scope);
  return sql
    .exec<{ n: number }>(
      // threads_unread, named: without statistics the planner takes threads_list (done=?) and
      // reads every open thread kept, read or not, on every signed-in page.
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM threads INDEXED BY threads_unread WHERE unread = 1 AND done = 0 AND " +
        scoped.sql +
        " LIMIT ?)",
      ...scoped.args,
      UNREAD_MOST,
    )
    .one().n;
}

/** Read one thread. Its key, or undefined when there's no such thread (or it's done). */
function readThread(
  sql: SqlStorage,
  threadId: number,
  now: number,
): string | undefined {
  const t = selectThreadById(sql, threadId);
  if (t === undefined || t.done !== 0) return undefined;
  sql
    .exec(
      "UPDATE threads SET unread = 0, last_read_at = ? WHERE thread_id = ? AND unread = 1 RETURNING thread_id",
      now,
      threadId,
    )
    .toArray();
  return t.key;
}

/**
 * Read what's unread and updated up to `lastReadAt` (in one repository, or all), at most `limit` of
 * it, found through threads_unread. The threads read.
 */
function readUpTo(
  sql: SqlStorage,
  lastReadAt: number,
  repoId: number | null,
  now: number,
  scope: Inbox.Scope | null,
  limit: number,
): { readonly key: string; readonly updatedAt: number }[] {
  const scoped = scopeTerm(scope);
  return sql
    .exec<{ key: string; updatedAt: number }>(
      "UPDATE threads SET unread = 0, last_read_at = ? WHERE thread_id IN (" +
        "SELECT thread_id FROM threads INDEXED BY threads_unread " +
        "WHERE unread = 1 AND done = 0 AND updated_at <= ? AND (? IS NULL OR repo_id = ?) AND " +
        scoped.sql +
        " LIMIT ?) RETURNING key, updated_at AS updatedAt",
      now,
      lastReadAt,
      repoId,
      repoId,
      ...scoped.args,
      limit,
    )
    .toArray();
}

/** Where a walk of the list is. */
interface ListAt {
  readonly updatedAt: number;
  readonly threadId: number;
}

/**
 * Of the `limit` threads after `cursor`, newest first and none updated before `from`, those last read at `at` and
 * read still: the keys, and where the walk goes on; null at its end.
 */
function readAt(
  sql: SqlStorage,
  at: number,
  from: number,
  cursor: ListAt | null,
  scope: Inbox.Scope | null,
  limit: number,
): { readonly keys: readonly string[]; readonly next: ListAt | null } {
  const scoped = scopeTerm(scope);
  const rows = sql
    .exec<{ key: string; updatedAt: number; threadId: number; hit: number }>(
      "SELECT key, updated_at AS updatedAt, thread_id AS threadId, (unread = 0 AND last_read_at IS ? AND " +
        scoped.sql +
        ") AS hit FROM threads INDEXED BY threads_list WHERE done = 0 AND updated_at >= ?" +
        (cursor === null ? "" : " AND (updated_at, thread_id) < (?, ?)") +
        " ORDER BY updated_at DESC, thread_id DESC LIMIT ?",
      at,
      ...scoped.args,
      from,
      ...(cursor === null ? [] : [cursor.updatedAt, cursor.threadId]),
      limit,
    )
    .toArray();
  const last = rows.at(-1);
  return {
    keys: rows.filter((r) => r.hit === 1).map((r) => r.key),
    next:
      last === undefined || rows.length < limit
        ? null
        : { updatedAt: last.updatedAt, threadId: last.threadId },
  };
}

/** Done: out of the list for good (until it rings again). Its key, or undefined. */
function doneThread(sql: SqlStorage, threadId: number): string | undefined {
  return sql
    .exec<{ key: string }>(
      "UPDATE threads SET done = 1, unread = 0 WHERE thread_id = ? RETURNING key",
      threadId,
    )
    .toArray()[0]?.key;
}

/** Away this long, and the next look starts a new visit (githost#157, "Since they last looked"). */
const VISIT_GAP_MS = 30 * 60_000;
/** Within a visit, when it was last seen is kept to the minute: a load a minute writes nothing. */
const VISIT_TICK_MS = 60_000;

/**
 * A look at Home at `now`: where "since" counts from, the start of the visit before this one, or null
 * on a first visit. A visit starts after VISIT_GAP_MS away and holds still while it lasts, on every
 * device, with nothing to press. Three markers (visit:start, visit:last, visit:since), read together.
 */
function visit(sql: SqlStorage, now: number): number | null {
  const held = new Map(
    sql
      .exec<{ thing: string; at: number }>(
        "SELECT thing, at FROM marks WHERE thing IN ('visit:start', 'visit:last', 'visit:since')",
      )
      .toArray()
      .map((r) => [r.thing, r.at] as const),
  );
  const put = (thing: string, at: number) =>
    sql
      .exec(
        "INSERT INTO marks (thing, at) VALUES (?, ?) ON CONFLICT (thing) DO UPDATE SET at = excluded.at RETURNING thing",
        thing,
        at,
      )
      .toArray();
  const start = held.get("visit:start");
  const last = held.get("visit:last");
  const since = held.get("visit:since") ?? null;
  if (start === undefined || last === undefined) {
    put("visit:start", now);
    put("visit:last", now);
    return null;
  }
  if (now - last > VISIT_GAP_MS) {
    put("visit:since", start);
    put("visit:start", now);
    put("visit:last", now);
    return start;
  }
  if (now - last > VISIT_TICK_MS) put("visit:last", now);
  return since;
}

/** A marker as it stands; undefined where it was never set. */
const selectMark = (sql: SqlStorage, thing: string): number | undefined =>
  sql
    .exec<{ at: number }>("SELECT at FROM marks WHERE thing = ?", thing)
    .toArray()[0]?.at;

/** Set a marker, back as well as on. */
function setMark(sql: SqlStorage, thing: string, at: number): void {
  sql
    .exec(
      "INSERT INTO marks (thing, at) VALUES (?, ?) ON CONFLICT (thing) DO UPDATE SET at = excluded.at RETURNING thing",
      thing,
      at,
    )
    .toArray();
}

/**
 * Move the read marker for `thing` to `at` unless it's already later (two tabs can't move it back);
 * `at` 0 only reads. Where it stood before. One row for each thing somebody has read (`read:<repoId>/<number>`, a
 * conversation), and none is ever removed: a name and a time.
 */
function moveMark(sql: SqlStorage, thing: string, at: number): number | null {
  const before =
    sql
      .exec<{ at: number }>("SELECT at FROM marks WHERE thing = ?", thing)
      .toArray()[0]?.at ?? null;
  if (at > (before ?? 0))
    sql
      .exec(
        "INSERT INTO marks (thing, at) VALUES (?, ?) " +
          "ON CONFLICT (thing) DO UPDATE SET at = MAX(marks.at, excluded.at) RETURNING thing",
        thing,
        at,
      )
      .toArray();
  return before;
}

/**
 * Retention's page: delete at most `limit` threads last updated before `before`, oldest first.
 * Returns how many went, so the caller knows whether a page was full.
 */
function pruneThreads(sql: SqlStorage, before: number, limit: number): number {
  return sql
    .exec<{ readonly key: string }>(
      "DELETE FROM threads WHERE thread_id IN (SELECT thread_id FROM (" +
        "SELECT * FROM (SELECT thread_id, updated_at FROM threads WHERE done = 0 AND updated_at < ?1 ORDER BY updated_at LIMIT ?2) " +
        "UNION ALL " +
        "SELECT * FROM (SELECT thread_id, updated_at FROM threads WHERE done = 1 AND updated_at < ?1 ORDER BY updated_at LIMIT ?2)" +
        ") ORDER BY updated_at LIMIT ?2) RETURNING key",
      before,
      limit,
    )
    .toArray().length;
}

/** When the oldest thread was last updated, open or done; null with none. */
function oldestThread(sql: SqlStorage): number | null {
  return sql
    .exec<{ readonly updatedAt: number | null }>(
      "SELECT MIN(at) AS updatedAt FROM (" +
        "SELECT MIN(updated_at) AS at FROM threads WHERE done = 0 " +
        "UNION ALL SELECT MIN(updated_at) FROM threads WHERE done = 1)",
    )
    .one().updatedAt;
}

export type { ListAt, ThreadState, ThreadWrite };
export {
  unreadKey,
  unreadNotices,
  UNREAD_MOST,
  oldestThread as oldest,
  pruneThreads as prune,
  countUnread,
  doneThread as done,
  foldThread as fold,
  getThread as get,
  getThreadByKey as getByKey,
  foldNotice,
  insertNotice,
  settleNotice,
  listThreads as list,
  putWroteTo,
  selectWroteTo,
  moveMark,
  visit,
  readKeys,
  readThread as read,
  readUpTo,
  readAt,
  selectMark,
  setMark,
  ringThread as ring,
  seenAdd,
  seenHas,
  selectStanding,
  selectReadByKey as selectRead,
  selectThreadById as selectById,
  selectShownFrom as shownFrom,
  selectUnreadFrom as unreadFrom,
  selectThreadByKey as selectByKey,
  threadsMigrations as migrations,
  withdrawThread as withdraw,
};
