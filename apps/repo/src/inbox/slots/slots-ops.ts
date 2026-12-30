// Settle and supersede (keyed by ids): the Inbox's pending slots.
//
// A notification is a claim on attention, so it says where things stand, never the steps taken.
// Each subject has one slot, keyed like the thread it becomes. A delivery carries the subject's state
// in its reason's terms, as facets, each versioned by the repository's event seq. The slot keeps what
// the principal last saw (`seen`) and the latest (`now`), facet by facet, so a stale or redelivered
// event changes nothing whatever order the queue brings it in.
//
// Every delivery pushes the slot's deadline out by its kind's settle time, never past the ceiling
// from its first change. When the deadline passes, slots/settle fires it: if no facet differs from
// `seen`, nothing is sent and an unread thread from it is withdrawn; otherwise the slot becomes the
// unread thread, or folds into it silently while it's unread, ringing again only when the reason
// rises. Reading the thread, or the actor's own look, moves `seen` to `now`.
//
// The agents' channel: a slot is ready when it rang at a token it wasn't acked at, its thread is
// unread, and no session was handed it within LEASE_MS (handed.ts: remembered, never a row). Settle (and a channel opening) sends the ready slots on the
// principal's open WebSockets as one "ready" frame; the agent acks each
// over HTTP. One that goes unacked is offered again at the next take or channel, with whatever folded in since.
//
// Who's asking: on an agent's Inbox (one with a chain), each line carries its
// actor's relation to the agent and role on the repository. Settle reads them, with readability, in
// one Tenant call a turn (`POST /reach/roles`): the Tenant of the earliest due slot that needs one.
// Slots that need another Tenant, or don't fit the call's bounds, wait for the successor (due at
// once), never labeled from a guess.
//
// Interleaving (settle): the one await is that call, between reading the due slots and firing them;
// each slot is fired from its row as re-read in the second transaction.
import { failureLine } from "@githost/lib/failure-line";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as MentionsOps from "../mentions/mentions-ops.ts";
import * as Inbound from "@githost/lib/inbound";
import { PRIORITY_FOREGROUND } from "@githost/lib/queue";
import type * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { countItems } from "@githost/lib/row-meter-part";
import { addressed } from "../inbox-addressed.ts";
import * as WatchesSql from "../watches/watches-sql.ts";
import type * as Ctx from "../inbox-context.ts";
import { openSockets } from "../../sockets.ts";
import {
  APPROVAL,
  actorOf,
  doneOf,
  changeOf,
  isIdList,
  isReason,
  netChangeOf,
  parseText,
  reachOf,
  repoRefOf,
  stored,
  subjectOf,
  watchMatchOf,
  wroteOf,
} from "../inbox-json.ts";
import { DELIVERY_LINES, MAX_ROLE_CALLS, RECHECKED } from "../inbox-routes.ts";
import { NOTHING, parseScope, withheldBy } from "../inbox-scope.ts";
import * as Inbox from "../inbox.ts";
import * as MutesSql from "../mutes/mutes-sql.ts";
import * as PushOps from "../push/push-ops.ts";
import * as PushSql from "../push/push-sql.ts";
import { accessAmong, type Access } from "../readable-ops.ts";
import * as ThreadsNamed from "../threads/threads-named.ts";
import * as ThreadsSql from "../threads/threads-sql.ts";
import {
  doneWords,
  priorityOf,
  reasonOf as reasonProps,
  type SettleKind,
  wakes,
} from "@githost/github-shapes/notifications";
import { isAgentId, MODS_ID } from "@githost/directory/read";
import type { Role } from "../../repo/actions.ts";
import * as Reach from "../../tenant/reach/reach.ts";
import { isObject } from "../../tenant/tenant-parse.ts";
import * as AsksSql from "../asks/asks-sql.ts";
import * as ChainSql from "../chain/chain-sql.ts";
import * as TimelineOps from "../timeline/timeline-ops.ts";
import * as WakeOps from "../wake/wake-ops.ts";
import * as WordOps from "../wake/word-ops.ts";
import * as WakeSql from "../wake/wake-sql.ts";
import * as Asks from "./asks.ts";
import * as Handed from "./handed.ts";
import * as SlotsSql from "./slots-sql.ts";
import type { Held } from "./slots-sql.ts";

/**
 * Tenant calls settle's offer makes at most. The Inbox's alarm may spend ALARM_BUDGETS.InboxDomain (10, and a found() retry a message)
 * in all, and settle needs its own readability check and the directory's call besides, so a settle
 * asks fewer than a request may (MAX_ROLE_CALLS), with room to spare. What a round doesn't reach
 * waits for the next, as a page's cut does.
 */
const SETTLE_ROLE_CALLS = 6;

/** slots/settle: fire what's due, and offer what's ready. Must not be lost; a Tenant call, and the offer's. */
interface SettleMessage {
  readonly type: "slots/settle";
}

/**
 * Settle at `at`, or sooner if one already waits for an earlier time. The slots say when each is due,
 * so one message waits for the earliest, and each run queues the next.
 */
function settleAt(
  sql: Ctx.Context["sql"],
  at: number,
  failing?: true | "still",
): void {
  QueueSql.ensure<SettleMessage>(
    sql,
    { type: "slots/settle" },
    { priority: PRIORITY_FOREGROUND, scheduled: at, failing },
  );
}

const settlePolicy: Queue.TypePolicy = {
  kind: "must-not-be-lost",
  ifStuck: "untold",
  why:
    "A slot that never settles is a notification never shown or taken, and a quiet principal may get " +
    "no later cause for days. Scheduled: it runs at the earliest slot's deadline. A failed readability " +
    "check is recorded on the slots' own rows, with a backoff, and never thrown.",
  cost: 1 + 1 + SETTLE_ROLE_CALLS,
  // A turn of SETTLE_TURN lines, each a thread written (3, with its indexes) and its slot fired
  // (1): measured with the api suite at a full turn, 233 read and 202 written.
  rows: { read: 260, written: 230 },
};

/**
 * How long each kind waits for more. What's asked of someone waits least: an agent with nothing else
 * to do is waiting for it. Two seconds still folds what one act does (an issue opened, assigned and
 * commented on) into one line, and an ask undone later than that is withdrawn while it's unread.
 */
const SETTLE_MS: Readonly<Record<SettleKind, number>> = {
  ask: 2_000,
  comment: 5_000,
  file: 30_000,
  board: 60_000,
};
/** The longest a slot waits after its first change, however often it keeps changing. */
const SETTLE_CEILING_MS = 300_000;
/** The same for a slot with an ask in it: no conversation around an ask holds it back for long. */
const ASK_CEILING_MS = 10_000;
/**
 * The factor every settle wait and ceiling is taken at: env NOTIFY_SETTLE when it's a number in
 * (0, 1] (a local host's suites, which wait on what settles), else 1, production's.
 */
function settleFactor(setting: string | undefined): number {
  const f = Number(setting ?? "");
  return setting !== undefined && setting !== "" && f > 0 && f <= 1 ? f : 1;
}

/** Slots one settle fires at most; the rest wait for its successor, due at once. */
const SETTLE_TURN = 50;
/** A failed readability check waits this long, doubling per attempt, up to the ceiling. */
const RETRY_MS = 30_000;
/** How long a line addressed to someone who can't read it yet is kept for them, and how many are: in all,
 * and from one repository, so a stranger's own can't take the places of the rest. */
const HOLD_MS = 7 * 86_400_000;
const MAX_HELD = 200;
const MAX_HELD_REPO = 20;

/** How long a reason's line settles: github-shapes' one reasons table says. */
function kindOf(reason: string): SettleKind {
  return reasonProps(reason)?.settle ?? "file";
}

/** The subjects an invitation is about, which its invitee hears of before they can read the repository. */
const INVITATION_TYPES: ReadonlySet<string> = new Set([
  "RepositoryInvitation",
  "OrganizationInvitation",
]);

/** The subjects an agent's own role line is told as: a notice, whose words are the Tenant's own. */
const ROLE_TYPES: ReadonlySet<string> = new Set(["AccountNotice"]);

/** The facets that are what's said or done on a subject, not what's asked of whoever hears. */
const FACET_KIND: Readonly<Record<string, SettleKind>> = {
  comments: "comment",
  title: "file",
  body: "file",
  labels: "file",
  milestone: "file",
  state: "file",
  draft: "file",
  base: "file",
  head: "file",
};

/** How long a facet waits: an assignee's comments and edits aren't asks, though their reason is. */
function facetKind(k: string, reason: string): SettleKind {
  const kind = kindOf(reason);
  if (kind !== "ask") return kind;
  return k.startsWith(WROTE) ? "comment" : (FACET_KIND[k] ?? kind);
}

/** The facets that keep what someone wrote (notify-state.ts `wroteFacet`). */
const WROTE = "wrote:";
/** Written texts a slot keeps unheard at most, the latest: the line's comment count says the rest. */
const WROTE_KEPT = 20;

/**
 * Drop the words a slot holds that are heard or taken back, and all but the latest WROTE_KEPT still
 * unheard. A slot keeps someone's words only until they're told, so a busy subject's row doesn't
 * grow with its comments, and a copy doesn't outlive its purpose.
 */
function forgetWords(seen: Held, now: Held): void {
  const unheard: [string, number][] = [];
  const questions = questionsIn(now);
  for (const [k, n] of Object.entries(now)) {
    if (!k.startsWith(WROTE)) continue;
    // A question is quoted until it's answered, read or not.
    if (questions.has(k) && n[0] !== "") continue;
    if (n[0] === "" || seen[k]?.[0] === n[0]) {
      delete now[k];
      delete seen[k];
    } else unheard.push([k, n[1]]);
  }
  for (const [k] of unheard.toSorted((a, b) => b[1] - a[1]).slice(WROTE_KEPT)) {
    delete now[k];
    delete seen[k];
  }
  forgetWholes(seen, now);
}

/** Where each question the owner hasn't answered was asked: the newest, and those behind it. */
const questionsIn = (now: Held): ReadonlySet<string> =>
  new Set(
    [Asks.awaited(now), ...Asks.alsoAwaited(now).map((q) => q.where)].flatMap(
      (where) => where ?? [],
    ),
  );

/** Unheard comments a slot keeps the whole text of: the latest, as many as a delivery's line shows whole. */
const WHOLES_KEPT = 3;

/**
 * Drop the whole text of what's unheard but for what's shown whole: the question the owner hasn't answered, the latest
 * WHOLES_KEPT, and the latest that names somebody of each of as many authors (ready-ops.ts mentionsIn). The rest keep their
 * opening words and passages. A row holds a text up to four times and can't pass 2 MB, so how many it has is bounded.
 */
function forgetWholes(seen: Held, now: Held): void {
  const question = Asks.awaited(now);
  const unheard = Object.entries(now)
    .flatMap(([k, [value]]) => {
      const w =
        k.startsWith(WROTE) && seen[k]?.[0] !== value
          ? wroteOf(k, value)
          : undefined;
      return w === undefined ? [] : [{ k, w }];
    })
    .toSorted((a, b) =>
      b.w.at === a.w.at ? b.w.id - a.w.id : b.w.at - a.w.at,
    );
  const naming = new Map<number, string>();
  for (const { k, w } of unheard)
    if (w.passages.length > 0 && naming.size < WHOLES_KEPT && !naming.has(w.by))
      naming.set(w.by, k);
  const kept = new Set([
    question,
    ...unheard.slice(0, WHOLES_KEPT).map(({ k }) => k),
    ...naming.values(),
  ]);
  for (const { k, w } of unheard) {
    const held = now[k];
    if (held === undefined || w.whole === undefined || kept.has(k)) continue;
    const [value, ...rest] = held;
    now[k] = [withoutWhole(value), ...rest];
  }
  // One behind the newest, once heard, keeps its opening words and passages: they say what's asked, and many may wait.
  for (const { where } of Asks.alsoAwaited(now)) {
    const held = now[where];
    if (held === undefined || seen[where]?.[0] !== held[0]) continue;
    const [value, ...rest] = held;
    if (wroteOf(where, value)?.whole === undefined) continue;
    now[where] = [withoutWhole(value), ...rest];
    seen[where] = now[where];
  }
}

/** A `wrote:` facet's value with its opening words and passages alone. */
function withoutWhole(value: string): string {
  const v = parseText(value);
  if (!isObject(v)) return value;
  const { whole: _, ...rest } = v;
  return JSON.stringify(rest);
}

/**
 * Which reason names a thread when several facets changed, and whether an unread thread rings again:
 * the reasons table's order, a request above what's said to you.
 */
const rank = (r: string): number => priorityOf(r);

/** The paths a watch's line names at most. */
const NAMED_PATHS = 5;
/** The most a line names of who changed it since it was last heard. */
const CHANGED_BY = 5;
const ZERO_OID = "0000000000000000000000000000000000000000";

/** The slot (and thread) a subject is kept under: `<repoId>|<Type>|<id>`, `0|…` with no repository. */
function subjectKey(
  repo: Inbox.RepoRef | null,
  subject: Inbox.Subject,
  watch: Inbox.WatchMatch | null,
): string {
  const repoPart = repo === null ? "0" : String(repo.repoId);
  if (watch !== null) return repoPart + "|Watch|" + watch.watchId;
  const id =
    subject.number !== undefined
      ? String(subject.number)
      : (subject.id ?? subject.url);
  return repoPart + "|" + subject.type + "|" + id;
}

/**
 * A delivery's slot: its subject's, but a watch's answer has one to itself (still under its subject's
 * type, which says what permission its line asks for), so it's heard whole, once, whatever else is
 * going on with the subject.
 */
function keyOf(d: Inbox.Delivery): string {
  return isAnswer(d.reason) && d.repo !== null
    ? String(d.repo.repoId) + "|" + d.subject.type + "|answer:" + d.event
    : subjectKey(d.repo, d.subject, d.watch);
}

/**
 * Whether it's a watch's answer, which a mute lets through. By its reason, which only the watch's
 * repository gives: another slot's key can hold a name someone chose, such as a file's.
 */
const isAnswer = (reason: string | null): boolean => reason === "watch_done";

/** What a delivery says of the subject's state; one with none changes by its event alone. */
function stateOf(d: Inbox.Delivery): Inbox.SlotState {
  if (d.state !== null) return d.state;
  if (d.watch !== null)
    return {
      v: d.at,
      now: { range: d.watch.after },
      was: { range: d.watch.before },
    };
  return { v: d.at, now: { event: d.event }, was: { event: "" } };
}

/** The facets that differ between what was seen and what is now, in name order. */
const differing = (seen: Held, now: Held): string[] =>
  Object.keys(now)
    .toSorted()
    .filter((k) => Asks.canBeNews(k) && seen[k]?.[0] !== now[k]?.[0]);

/** A comparable token of the slot's state now (the fired and delivered markers). */
const tokenOf = (now: Held): string =>
  JSON.stringify(
    Object.keys(now)
      .toSorted()
      .map((k) => [k, now[k]?.[0] ?? ""]),
  );

/**
 * How a slot's pending change asks to be heard once `next` folds in: `now` wins, then no choice, so
 * it's `send` only when every change since the subject was last heard was only sent, and `list` only
 * when each was only heard of by watching.
 */
function foldReach(
  pending: Inbox.ReachChoice | null | undefined,
  next: Inbox.ReachChoice | null,
): Inbox.ReachChoice | null {
  if (pending === undefined) return next;
  if (pending === "now" || next === "now") return "now";
  if (pending === null || next === null) return null;
  return pending === "list" ? next : pending;
}

/** Two matches of one watch as one: the first's start, the latest's end, the paths together. */
function widen(old: Inbox.WatchMatch, w: Inbox.WatchMatch): Inbox.WatchMatch {
  const named = [...new Set([...old.paths, ...w.paths])].toSorted();
  const whole = old.paths.length === old.total && w.paths.length === w.total;
  return {
    ...w,
    before: old.before,
    paths: named.slice(0, NAMED_PATHS),
    total: whole ? named.length : Math.max(old.total, w.total, named.length),
  };
}

/** One of the agent's own asked, among `asks.pending`: no account has this id. */
const OWN = 0;
/** People and agents a line keeps as having asked, between two settles: their roles fit one call. */
const MAX_ASKS = 20;

/**
 * Who a line for an agent is from: OWN for githost, the agent itself, its owner, an agent above it or
 * one of the same owner, known here without asking anyone; anyone else by id, judged at settle
 * (onlyOthers).
 */
function askOf(
  context: Ctx.Context,
  actor: Inbox.Delivery["actor"],
  reason: Inbox.Delivery["reason"],
): number {
  const self = context.entity.accountId;
  if (!isAgentId(self)) return OWN;
  // No one wrote a mod's notice, but it's no more the agent's own than a mod's comment is.
  if (reason === "hook") return MODS_ID;
  if (actor === null || actor.accountId === self) return OWN;
  const chain = ChainSql.select(context.sql);
  const id = actor.accountId;
  const own =
    chain === undefined ||
    id === chain.owner ||
    (isAgentId(id) &&
      (chain.chain.includes(id) || actor.ownerId === chain.owner));
  return own ? OWN : id;
}

/**
 * Whether a message from `sender` may wait: it's to an agent, from outside its tree (onlyOthers, for
 * a line with no repository). Said alike whatever its budget, which is its owner's business, and
 * before the agent has ever called, when only the directory says whose it is (`home`).
 */
function mayWait(
  context: Ctx.Context,
  sender: { readonly id: number; readonly owner: number | null },
  home: number,
): boolean {
  const self = context.entity.accountId;
  return !(
    !isAgentId(self) ||
    sender.id === self ||
    sender.id === home ||
    sender.owner === home ||
    ChainSql.select(context.sql)?.chain.includes(sender.id) === true
  );
}

/**
 * The newest thing someone this agent answers to (its owner, or a person or an agent in its chain)
 * addressed to it on a slot's subject, `d` counted: what may start it again once its session was
 * canceled (auth's wakeCheck). Anyone may write to an agent, so never anyone else: a stranger, or two
 * agents writing to each other, would undo a person's cancel. Kept beside the slot's facets, which say
 * neither who nor when. An assignment isn't one: it starts an agent that isn't running by itself, as the
 * assigner with the issue as its goal (issues-assign-start.ts), or is refused; counted here too, the
 * two would race, and an assignment that mayn't start an agent would start it anyway.
 */
function addressedBy(
  context: Ctx.Context,
  d: Inbox.Delivery,
  reason: string,
  held: string | null,
): Inbound.WakeAsked | null {
  const before = stored(held, askedIn) ?? null;
  const self = context.entity.accountId;
  if (!isAgentId(self) || d.actor === null) return before;
  if (!isReason(reason) || !addressed(reason) || reason === "assign")
    return before;
  // Only sent (its writer can't write there, or a mod's word for everyone else): it waits for a turn,
  // and starts none, its owner's included.
  if (d.reach === "send") return before;
  const by = d.actor.accountId;
  // Who it answers to; before its first call, only its home, when the line names it.
  const chain = ChainSql.select(context.sql);
  const above =
    chain !== undefined
      ? ChainSql.linksOf(chain)
      : d.home === undefined
        ? []
        : [d.home];
  if (by === self || !above.includes(by)) return before;
  return before !== null && before.at >= d.at ? before : { by, at: d.at };
}

const askedIn = (v: unknown): Inbound.WakeAsked | undefined =>
  Inbound.isWakeAsked(v) ? v : undefined;

/**
 * Keep who asks, when it matters. A line already settling with no row has one of the agent's own in
 * it, and anyone may add to that.
 */
function noteAsk(
  context: Ctx.Context,
  key: string,
  ask: number,
  settling: boolean,
): void {
  const { sql } = context;
  const was = AsksSql.select(sql, key);
  if (ask === OWN) {
    if (was !== undefined) AsksSql.writePending(sql, key, [OWN]);
    return;
  }
  if (was === undefined && settling) return;
  const pending = was?.pending ?? [];
  if (
    pending.includes(OWN) ||
    pending.includes(ask) ||
    pending.length >= MAX_ASKS
  )
    return;
  AsksSql.writePending(sql, key, [...pending, ask]);
}

/** The facets that say something is asked of the principal until it's answered or withdrawn: "1" or "0". */
const STANDING: ReadonlySet<string> = new Set(["review", "assigned"]);

/** A facet as `now` holds it, with whose act set it where an ask is read from it (asks.ts), or it's a mention. */
const heldBy = (
  k: string,
  value: string,
  v: number,
  tag: string,
  actor: Inbox.ActorRef | null,
): Held[string] =>
  actor !== null && (Asks.asks(k) || k === "mention")
    ? [value, v, tag, actor.accountId]
    : [value, v, tag];

/**
 * Whether `value` asks again for what the principal put away with Done (at `done`). Withdrawn and asked
 * again before it settled, it would compare the same and say nothing, while what's ready shows it
 * (asks.ts): put away, it's a new ask, and rings as one. Without a Done it stays silent. Asked by name
 * of what only the author's answer asked so far, it rings too: that one never did.
 */
const askedAnew = (
  k: string,
  value: string,
  v: number,
  seen: Held[string] | undefined,
  now: Held[string] | undefined,
  done: number,
): boolean =>
  STANDING.has(k) &&
  value === "1" &&
  seen?.[0] === "1" &&
  v > done &&
  (seen[1] <= done || now?.[2] === Asks.BY_ANSWER);

/**
 * The author's answer asks for the review again: whoever was asked for one gave it, and the pull
 * request has waited on its reviewers since (NotifyRecord.recordTurn, which tells them only where
 * theirs wasn't an approval). From there it's a review asked for like any other (asks.ts), so Done and
 * whose move it is work as they do for one. Held as seen: the answer had its own notification.
 */
function answered(seen: Held, now: Held): void {
  const { review, turn } = now;
  if (review?.[0] !== "0" || turn?.[0] !== "1" || turn[1] <= review[1]) return;
  now.review = ["1", turn[1], Asks.BY_ANSWER];
  seen.review = ["1", turn[1], "r"];
}

/**
 * Whoever asked takes their question back: its own alone, as a person's, or another agent's asked since, still waits on
 * the owner. Whether it was the one held.
 */
function tookBack(
  seen: Held,
  now: Held,
  st: Inbox.SlotState,
  actor: Inbox.ActorRef | null,
): boolean {
  if (actor === null) return false;
  const question = now[Asks.ANSWER];
  // Asked anew since, under another: that one stands. One that moved up is as old as when it was asked.
  const behind = now[Asks.behindKey(actor.accountId)];
  if (behind !== undefined && behind[1] >= st.v) return false;
  const dropped = Asks.dropBehind(seen, now, actor.accountId);
  if (
    question === undefined ||
    (!dropped && question[1] >= st.v) ||
    question[3] !== actor.accountId ||
    Asks.awaited(now) === undefined
  )
    return dropped;
  const version = Math.max(question[1], st.v);
  now[Asks.ANSWER] = ["", version, Asks.TOOK_BACK];
  seen[Asks.ANSWER] = ["", version, Asks.TOOK_BACK];
  return true;
}

/**
 * Somebody asks a person something where another's question may wait already (githost#1162): the one they'd replace is
 * kept behind theirs. Theirs is kept there itself where it comes late, after a newer one or the end of one, and then it's
 * true: what the slot holds of it is new. Whether it's over already is `inOrder`'s to say.
 */
function askedToo(
  context: Ctx.Context,
  row: SlotsSql.SlotRow | undefined,
  seen: Held,
  now: Held,
  st: Inbox.SlotState,
  d: Inbox.Delivery,
): boolean {
  const self = context.entity.accountId;
  const where = st.now[Asks.ANSWER] ?? "";
  const asker = d.actor?.accountId;
  const newest = now[Asks.ANSWER];
  if (
    row === undefined ||
    newest === undefined ||
    where === "" ||
    where === Inbox.TAKEN_BACK ||
    asker === undefined ||
    isAgentId(self)
  )
    return false;
  if (newest[1] >= st.v) {
    if (
      newest[1] === st.v ||
      newest[3] === asker ||
      (now[Asks.behindKey(asker)]?.[1] ?? 0) >= st.v
    )
      return false;
    Asks.keepBehind(seen, now, {
      by: asker,
      at: d.at,
      where,
      version: st.v,
      tag: d.reason ?? row.reason,
    });
    return true;
  }
  const [asked, version, tag, held] = newest;
  const words = wroteOf(asked, now[asked]?.[0] ?? "");
  const by = held ?? words?.by;
  if (
    asked !== "" &&
    version > row.askDone &&
    by !== undefined &&
    by !== asker &&
    by !== self &&
    Asks.newestAskedAt(now) === undefined
  )
    Asks.keepBehind(seen, now, {
      by,
      // The slot's own time is of the newest thing asked there, which may be a mention that asks nothing.
      at:
        (row.ask === "mention" && Asks.askedIn("mention", now) === version
          ? row.askAt
          : words?.at) ??
        row.askAt ??
        row.at,
      where: asked,
      version,
      tag,
    });
  Asks.dropBehind(seen, now, asker);
  return false;
}

/**
 * Fold a delivery into its slot (the principal's own repository notification, or a subject with no
 * repository). Returns the slot's deadline when one is pending, undefined when nothing is. Call
 * inside the delivery's transaction.
 */
function deliverSlot(
  context: Ctx.Context,
  d: Inbox.Delivery,
  reason: string,
  t: number,
): number | undefined {
  const sql = context.sql;
  const key = keyOf(d);
  const st = stateOf(d);
  const row = SlotsSql.select(sql, key);
  const seen: Held = row === undefined ? {} : SlotsSql.heldOf(row.seen);
  const now: Held = row === undefined ? {} : SlotsSql.heldOf(row.now);
  const held: Held = { ...now };
  // Another question asked there would hide that they ended the one before it.
  const over =
    row === undefined ||
    st.now[Asks.ANSWER] === undefined ||
    // One still held and not put away waits though nothing there is ready: the issue is closed, and may be reopened.
    (Asks.awaited(now) !== undefined &&
      (now[Asks.ANSWER]?.[1] ?? 0) > row.askDone)
      ? null
      : Asks.overOf({ now, ask: row.ask, askAt: row.askAt });
  if (over !== null) Asks.keepOver(seen, now, over);
  const waiting = row !== undefined && differing(seen, now).length > 0;
  let moved = askedToo(context, row, seen, now, st, d);
  let earlier = false;
  for (const [k, value] of Object.entries(st.now)) {
    if (k === Asks.ANSWER && value === Inbox.TAKEN_BACK) {
      moved = tookBack(seen, now, st, d.actor) || moved;
      continue;
    }
    const s0 = seen[k];
    // Read (or acted on) at this version or later: old news.
    if (s0 !== undefined && s0[2] !== "w" && s0[1] >= st.v) continue;
    // What the principal saw is the state before the earliest change it's told of.
    if (s0 === undefined || (s0[2] === "w" && st.v - 1 < s0[1])) {
      seen[k] = [st.was[k] ?? "", st.v - 1, "w"];
      earlier = earlier || s0 !== undefined;
    }
    const n0 = now[k];
    if (n0 === undefined || n0[1] < st.v) {
      if (askedAnew(k, value, st.v, seen[k], n0, row?.askDone ?? 0))
        seen[k] = ["0", st.v - 1, "r"];
      now[k] = heldBy(k, value, st.v, reason, d.actor);
      moved = true;
    }
  }
  if (!moved) {
    if (earlier && row !== undefined)
      SlotsSql.updateSeen(sql, key, seen, rowAsk(row, seen, now), t);
    return row?.due ?? undefined;
  }
  // The slot waits as its most pressing pending change does: a slower one folds in behind an ask
  // rather than holding it back.
  const moving =
    (row?.due ?? null) === null ? Object.keys(st.now) : differing(seen, now);
  const kind = moving
    .map((k) => facetKind(k, now[k]?.[2] ?? reason))
    .reduce<SettleKind>(
      (a, b) => (SETTLE_MS[b] < SETTLE_MS[a] ? b : a),
      "board",
    );
  const firstAt = row?.firstAt ?? t;
  const f = settleFactor(context.env.NOTIFY_SETTLE);
  const due =
    kind === "ask"
      ? Math.max(
          t,
          Math.min(t + SETTLE_MS.ask * f, firstAt + ASK_CEILING_MS * f),
        )
      : Math.min(
          firstAt + SETTLE_CEILING_MS * f,
          Math.max(row?.due ?? 0, t + SETTLE_MS[kind] * f),
        );
  const by: number[] =
    row === undefined ? [] : [...(stored(row.by, idsOf) ?? [])];
  if (
    d.actor !== null &&
    !by.includes(d.actor.accountId) &&
    by.length < CHANGED_BY
  )
    by.push(d.actor.accountId);
  const next = d.reach ?? null;
  let watch: Inbox.WatchMatch | null = null;
  if (d.watch !== null) {
    const old = row === undefined ? undefined : stored(row.watch, watchMatchOf);
    watch = old === undefined ? d.watch : widen(old, d.watch);
  }
  const since = Asks.inOrder(seen, now, row?.askDone ?? 0, st.v);
  forgetWords(seen, now);
  const ask = Asks.askOf({
    reason,
    subjectType: d.subject.type,
    seen,
    now,
    done: row?.askDone ?? 0,
  });
  noteAsk(
    context,
    key,
    askOf(context, d.actor, d.reason),
    (row?.due ?? null) !== null,
  );
  SlotsSql.upsert(sql, {
    key,
    repoId: d.repo?.repoId ?? null,
    repo: d.repo === null ? null : JSON.stringify(d.repo),
    subject: JSON.stringify(d.subject),
    reason,
    seen,
    now,
    actor: d.actor === null ? null : JSON.stringify(d.actor),
    by,
    watch: watch === null ? null : JSON.stringify(watch),
    retiredMentionId: d.retiredMentionId,
    retiredMentionAt: d.retiredMentionAt ?? null,
    admin: d.admin,
    reach: foldReach(waiting ? (reachOf(row.reach) ?? null) : undefined, next),
    asked: addressedBy(context, d, reason, row?.asked ?? null),
    ...(row === undefined
      ? { ask, askAt: d.at }
      : askInOrder(row.ask, ask, held, now, since, d.at)),
    firstAt,
    due,
    at: d.at,
    updatedAt: t,
  });
  settleAt(sql, due);
  return due;
}

const idsOf = (v: unknown): readonly number[] | undefined =>
  isIdList(v) ? v : undefined;

/**
 * The actor's own change is a look: it saw the subject as it made it. Moves `seen` to the state at
 * the look's version; closes the slot (and reads its thread) when nothing newer is pending. No slot,
 * nothing to do.
 */
function lookSlot(context: Ctx.Context, d: Inbox.Delivery, t: number): void {
  const sql = context.sql;
  const key = subjectKey(d.repo, d.subject, null);
  const st = stateOf(d);
  const row = SlotsSql.select(sql, key);
  if (row === undefined) return;
  const seen = SlotsSql.heldOf(row.seen);
  const now = SlotsSql.heldOf(row.now);
  for (const [k, n] of Object.entries(now))
    if (n[1] <= st.v) seen[k] = [n[0], n[1], "r"];
  for (const [k, to] of Object.entries(st.now)) {
    const s0 = seen[k];
    const n0 = now[k];
    // They write where nobody waits on their answer.
    if (k === Asks.ANSWER && n0 === undefined) continue;
    // Their own words are nothing to tell them: held, they'd stay until somebody else wrote there.
    if (k.startsWith(WROTE) && n0 === undefined) continue;
    // A review nobody asked them for answers no request, so its author's answer asks nothing of them.
    const value = k === "review" && n0 === undefined ? "" : to;
    if (s0 === undefined || s0[1] < st.v) seen[k] = [value, st.v, "r"];
    if (n0 === undefined || n0[1] < st.v)
      now[k] = [value, st.v, n0?.[2] ?? row.reason];
  }
  wroteThere(seen, now, st, d.at);
  answered(seen, now);
  keepLook(sql, row, seen, now, t, st.v);
}

/** Keep what a look left of the slot; with nothing newer pending, it's closed and its thread read. */
function keepLook(
  sql: Ctx.Context["sql"],
  row: SlotsSql.SlotRow,
  seen: Held,
  now: Held,
  t: number,
  version: number,
): void {
  const { key } = row;
  const since = Asks.inOrder(seen, now, row.askDone, version);
  const open = differing(seen, now).length > 0;
  const { ask, askAt } = rowAskInOrder(row, seen, now, since, t);
  SlotsSql.look(sql, key, seen, now, t, open, ask, askAt);
  if (open) return;
  AsksSql.forget(sql, key);
  ThreadsSql.readKeys(sql, [key], t);
}

/**
 * The owner wrote there at `at`, which answers everybody who had asked by then: also one whose question the slot no longer
 * holds, another having asked before this was handled. Whether the slot changed.
 */
const wroteThere = (
  seen: Held,
  now: Held,
  st: Inbox.SlotState,
  at: number,
): boolean =>
  st.now[Asks.ANSWER] === "" &&
  now[Asks.ANSWER] !== undefined &&
  Asks.keepOver(seen, now, { at, answered: true });

/**
 * The principal called the goal `by.from` works on here, at `by.at`. What it had written to them by then is
 * read, with the mention that came with it. Called done, what it had asked is answered too; called not yet, a
 * question stands. An issue opened with both words for them and an assignment still assigns them, until they
 * read it. A question is compared by when it was asked, since whoever says this knows no event of the
 * repository's.
 *
 * With `gone`, `by.from` has ended instead: its question alone goes, and what it wrote is still to be read, unless they
 * `closed` the question themselves: left unread, it would keep the question on their Home (githost#886).
 */
function judgedElsewhere(
  context: Ctx.Context,
  key: string,
  by: {
    readonly from: number;
    readonly at: number;
    readonly done: boolean;
    readonly gone: boolean;
    readonly closed: boolean;
  },
  t: number,
): void {
  const reads = !by.gone || by.closed;
  const row = SlotsSql.select(context.sql, key);
  if (row === undefined) return;
  const seen = SlotsSql.heldOf(row.seen);
  const now = SlotsSql.heldOf(row.now);
  /** The versions at which it wrote to them. */
  const wrote = new Set(
    Object.entries(now).flatMap(([k, [value, version]]) => {
      const said = k.startsWith(WROTE) ? wroteOf(k, value) : undefined;
      return reads &&
        said !== undefined &&
        said.by === by.from &&
        said.at <= by.at
        ? [version]
        : [];
    }),
  );
  let moved = false;
  const question = now[Asks.ANSWER];
  const over = { at: by.at, answered: !by.closed };
  const behind = Asks.alsoAwaited(now, row.askDone).find(
    (q) => q.by === by.from && q.at <= by.at,
  );
  if ((by.done || by.gone) && behind !== undefined) {
    Asks.dropBehind(seen, now, by.from);
    Asks.keepOver(seen, now, over, by.from);
    if (reads) wrote.add(behind.version);
    moved = true;
  } else if (
    (by.done || by.gone) &&
    question?.[3] === by.from &&
    Asks.awaited(now) !== undefined &&
    // Under another ask (an assignment), when that was asked says nothing of this: the newest thing there does.
    (Asks.newestAskedAt(now) ??
      (row.ask === "mention" ? (row.askAt ?? row.at) : row.at)) <= by.at
  ) {
    now[Asks.ANSWER] = ["", question[1], by.closed ? Asks.CLOSED : question[2]];
    Asks.dropBehind(seen, now, by.from);
    Asks.keepOver(seen, now, over, by.from);
    if (reads) wrote.add(question[1]);
    moved = true;
  }
  for (const [k, [value, version]] of Object.entries(now)) {
    if (!wrote.has(version) || k === "assigned" || seen[k]?.[0] === value)
      continue;
    seen[k] = [value, version, "r"];
    moved = true;
  }
  if (moved) keepLook(context.sql, row, seen, now, t, question?.[1] ?? 0);
}

/**
 * What was written and already told of was edited or deleted (`rewrite`). The old words go at once,
 * from wherever this Inbox keeps them: the pending change, a delivery a session holds, the unread line
 * and the pushes waiting for it. The new ones only go into the pending change, and an unread line
 * settles again for them: that folds them in without ringing, and it's what asks whether the
 * principal still reads the repository, so nobody is given words written after they lost it.
 *
 * Nobody is told: whoever heard the old words, or never heard of them, hears nothing. An older edit
 * that arrives late, by way of a retired agent's Inbox, changes nothing newer: new words are taken
 * only where an older or the same version is held.
 */
function rewriteSlot(context: Ctx.Context, d: Inbox.Delivery, t: number): void {
  rewriteKey(context, keyOf(d), stateOf(d), d.repo, t);
}

/** The same by the slot's key; `repo` as it is now, or null to leave it. */
function rewriteKey(
  context: Ctx.Context,
  key: string,
  st: Inbox.SlotState,
  repo: Inbox.RepoRef | null,
  t: number,
): void {
  const sql = context.sql;
  const row = SlotsSql.select(sql, key);
  if (row === undefined) return;
  WakeSql.forgetSeen(sql, key, (facet) => facet in st.now);
  const seen = SlotsSql.heldOf(row.seen);
  const now = SlotsSql.heldOf(row.now);
  const line = SlotsSql.selectLine(sql, key);
  const lineSays =
    (line?.said ?? null) === null ? null : SlotsSql.heldOf(line?.said ?? "{}");
  // A delivery a session holds said the old words: its acknowledgment is of the new.
  const handed = Handed.saidOf(context, key);
  const was = stored(line?.change ?? null, netChangeOf);
  let items = was?.items ?? [];
  let held = false;
  let said = false;
  let renewed = false;
  // A question its author took back waits on nobody.
  const question = Asks.awaited(now);
  if (question !== undefined && st.now[question] === "") {
    // Whoever asked may not have heard yet that nobody can answer it.
    const asker = now[Asks.ANSWER]?.[3];
    now[Asks.ANSWER] = ["", st.v, Asks.TOOK_BACK];
    seen[Asks.ANSWER] = ["", st.v, Asks.TOOK_BACK];
    if (asker !== undefined) {
      Asks.dropBehind(seen, now, asker);
      Asks.keepOver(seen, now, { at: t, answered: false }, asker);
    }
    held = true;
  }
  for (const { by, where } of Asks.alsoAwaited(now)) {
    if (st.now[where] !== "") continue;
    Asks.dropBehind(seen, now, by);
    Asks.keepOver(seen, now, { at: t, answered: false }, by);
    held = true;
  }
  for (const [k, value] of Object.entries(st.now)) {
    const n0 = now[k];
    // The same version is the same words: a page of one rewrite, or one rewrite after another the
    // recording repository had no event between (a reference from elsewhere, NotifyRecord.recordNamedPage).
    if (n0 !== undefined && n0[1] > st.v) continue;
    const same = sameText(k, n0);
    if (items.some(same)) {
      said = true;
      items = items.filter((c) => !same(c));
    }
    const heard = n0 !== undefined && seen[k]?.[0] === n0[0];
    for (const at of [now, ...handed]) {
      const h = at[k];
      if (h === undefined) continue;
      held = true;
      if (value === "" || heard) delete at[k];
      else at[k] = [value, st.v, h[2]];
    }
    // The line says neither the old words nor, until it settles again, the new.
    if (lineSays?.[k] !== undefined) {
      held = true;
      delete lineSays[k];
    }
    if (now[k] === undefined) delete seen[k];
    else renewed = true;
  }
  if (!held && !said) return;
  const since = Asks.inOrder(seen, now, row.askDone, st.v);
  const { ask, askAt } = rowAskInOrder(row, seen, now, since, t);
  // An edit says the whole text again, also of one whose whole had been dropped.
  forgetWholes(seen, now);
  const thread = ThreadsSql.selectByKey(sql, key);
  const open = thread !== undefined && thread.unread === 1 && thread.done === 0;
  const again = renewed && open && row.due === null;
  SlotsSql.rewrite(sql, key, {
    seen,
    now,
    said: lineSays,
    change:
      was === undefined
        ? null
        : JSON.stringify({ by: was.by, items, text: lineOf(items) }),
    // As it is now: whether the settle asks for access is its visibility's to say.
    repo: repo === null ? row.repo : JSON.stringify(repo),
    due: again ? t : null,
    ask,
    askAt,
  });
  if (again) settleAt(sql, t);
  if (!said || !open) return;
  if (items.length > 0) {
    pushAsItStands(context, key);
    return;
  }
  PushSql.dropKey(sql, key);
  // It said nothing else. What's pending still settles, and folds into it.
  if (renewed || row.due !== null) return;
  ThreadsSql.withdraw(sql, key);
  SlotsSql.settleNothing(sql, key, t);
  AsksSql.forget(sql, key);
}

/**
 * Facets that are so and are no news (`quiet`): held as seen, so nothing settles or rings for them, and
 * what's ready follows (1 row read and 1 written, and slots_ask's entry where the ask comes or goes).
 * Nothing on a subject this Inbox has no slot for, and an older one arriving late changes nothing. But an agent's
 * step has a slot from the moment it's asked, though nobody is told while the agent goes on (githost#918).
 * A line that was only a question (its `ask`: an invitation, a budget asked for) is read once that's
 * answered or runs out: there's nothing left in it for anyone (githost#388). So is one about an agent, once all it
 * said is over (githost#1173).
 */
function quietSlot(context: Ctx.Context, d: Inbox.Delivery, t: number): void {
  const sql = context.sql;
  const key = keyOf(d);
  const row = SlotsSql.select(sql, key);
  const st = stateOf(d);
  const step = d.subject.type === "PermissionAsk";
  if (row === undefined) {
    if (step && d.reason !== null) openQuietly(context, key, d, st, d.reason);
    return;
  }
  const seen = SlotsSql.heldOf(row.seen);
  const now = SlotsSql.heldOf(row.now);
  const unheard = differing(seen, now).length > 0;
  let moved = false;
  for (const [k, value] of Object.entries(st.now)) {
    const n0 = now[k];
    if (
      n0 !== undefined &&
      (n0[1] > st.v || (n0[1] === st.v && n0[0] === value))
    )
      continue;
    seen[k] = [value, st.v, "r"];
    now[k] = heldBy(k, value, st.v, row.reason, d.actor);
    moved = true;
  }
  moved = wroteThere(seen, now, st, d.at) || moved;
  if (!moved) return;
  answered(seen, now);
  // Asked when it happened, as what a delivery asks is, so the two are in one order.
  keepQuiet(sql, row, seen, now, {
    version: st.v,
    at: d.at,
    // The agent's next step has a title of its own.
    subject: step ? JSON.stringify(d.subject) : undefined,
  });
  if (now["ask"]?.[0] === "0") ThreadsSql.withdraw(sql, key);
  // What was said of an agent is over, and it said nothing else. One still settling is withdrawn as it settles.
  if (
    d.subject.type === "Session" &&
    unheard &&
    row.due === null &&
    differing(seen, now).length === 0
  ) {
    ThreadsSql.withdraw(sql, key);
    SlotsSql.settleNothing(sql, key, t);
    AsksSql.forget(sql, key);
  }
}

/** The facets that say how a subject stands, whoever is told: nobody's words, and nothing asked of anybody. */
const STANDS: ReadonlySet<string> = new Set([
  "comments",
  "state",
  "draft",
  "title",
  "body",
  "base",
  "head",
]);

/** Whether a facet only says that something asked of the owner is over. */
const isOver = (k: string, value: string): boolean =>
  ((k === "assigned" || k === "review") && value === "0") ||
  (k.startsWith(APPROVAL) && value === "");

/**
 * What a line nobody is to hear of changes in a slot this Inbox has (threads-ops.ts deliverBlocked): how the subject
 * stands, and what's over. Held as seen, unless another's change to the same facet is still to be told: that one stays
 * to be told, as things are now. So a count of comments leaves this one out. No slot, nothing to do.
 */
function followSlot(context: Ctx.Context, d: Inbox.Delivery): void {
  const sql = context.sql;
  const key = keyOf(d);
  const row = SlotsSql.select(sql, key);
  if (row === undefined) return;
  const st = stateOf(d);
  const seen = SlotsSql.heldOf(row.seen);
  const now = SlotsSql.heldOf(row.now);
  let moved = false;
  for (const [k, value] of Object.entries(st.now)) {
    const n0 = now[k];
    if (k === Asks.ANSWER && value === Inbox.TAKEN_BACK) {
      moved = tookBack(seen, now, st, d.actor) || moved;
      continue;
    }
    if (!STANDS.has(k) && !isOver(k, value)) continue;
    if (n0 !== undefined && n0[1] >= st.v) continue;
    const s0 = seen[k];
    const unheard = n0 !== undefined && s0?.[0] !== n0[0];
    const more = Number(value) - Number(st.was[k]);
    if (!unheard || isOver(k, value)) seen[k] = [value, st.v, "r"];
    else if (k === "comments" && s0 !== undefined && Number.isInteger(more))
      seen[k] = [String(Number(s0[0]) + more), s0[1], s0[2]];
    now[k] = [value, st.v, n0?.[2] ?? row.reason];
    moved = true;
  }
  if (moved) keepQuiet(sql, row, seen, now, { version: st.v, at: d.at });
}

/** Keep facets that are no news to the owner, with what's asked of them put in order. */
function keepQuiet(
  sql: Ctx.Context["sql"],
  row: SlotsSql.SlotRow,
  seen: Held,
  now: Held,
  by: {
    /** Of what changed them, and when it happened. */
    readonly version: number;
    readonly at: number;
    /** What the slot is about from now on, where that's another thing. */
    readonly subject?: string | undefined;
  },
): void {
  const since = Asks.inOrder(seen, now, row.askDone, by.version);
  const { ask, askAt } = rowAskInOrder(row, seen, now, since, by.at);
  SlotsSql.quiet(sql, row.key, by.subject, seen, now, ask, askAt);
}

/** Everybody whose question waits on the owner there. */
function askersOf(row: SlotsSql.SlotRow): readonly number[] {
  const now = SlotsSql.heldOf(row.now);
  const newest = now[Asks.ANSWER];
  return [
    ...(Asks.awaited(now) !== undefined &&
    newest?.[3] !== undefined &&
    newest[1] > row.askDone
      ? [newest[3]]
      : []),
    ...Asks.alsoAwaited(now, row.askDone).map((q) => q.by),
  ];
}

/** What `by` asked there waits no more, and everybody else's question does: the owner blocked them (githost#1176). */
function endAsked(
  context: Ctx.Context,
  row: SlotsSql.SlotRow,
  by: readonly number[],
  t: number,
): void {
  const seen = SlotsSql.heldOf(row.seen);
  const now = SlotsSql.heldOf(row.now);
  const version = now[Asks.ANSWER]?.[1] ?? 0;
  for (const asker of by) {
    if (now[Asks.ANSWER]?.[3] === asker) {
      now[Asks.ANSWER] = ["", version, Asks.CLOSED];
      seen[Asks.ANSWER] = now[Asks.ANSWER];
    }
    Asks.dropBehind(seen, now, asker);
    Asks.keepOver(seen, now, { at: t, answered: false }, asker);
  }
  keepQuiet(context.sql, row, seen, now, { version, at: t });
}

/**
 * A slot for something that waits on the owner and tells them nothing yet: every facet held as seen. Also where it's
 * over already (`ask` "0"), so that the asking, arriving late, opens nothing.
 */
function openQuietly(
  context: Ctx.Context,
  key: string,
  d: Inbox.Delivery,
  st: Inbox.SlotState,
  reason: string,
): void {
  const facets = Object.entries(st.now);
  const now: Held = Object.fromEntries(
    facets.map(([k, value]) => [k, heldBy(k, value, st.v, reason, d.actor)]),
  );
  const seen: Held = Object.fromEntries(
    facets.map(([k, value]) => [k, [value, st.v, "r"]]),
  );
  SlotsSql.upsert(context.sql, {
    key,
    repoId: d.repo?.repoId ?? null,
    repo: d.repo === null ? null : JSON.stringify(d.repo),
    subject: JSON.stringify(d.subject),
    reason,
    seen,
    now,
    actor: d.actor === null ? null : JSON.stringify(d.actor),
    by: [],
    watch: null,
    retiredMentionId: null,
    retiredMentionAt: null,
    admin: d.admin,
    reach: null,
    asked: null,
    ask: Asks.askOf({
      reason,
      subjectType: d.subject.type,
      seen,
      now,
      done: 0,
    }),
    askAt: d.at,
    firstAt: null,
    due: null,
    at: d.at,
    updatedAt: context.ports.now(),
  });
}

/** Whether a facet keeps what another issue's words said of this one (`referenced:<source>`). */
const isQuote = (k: string): boolean =>
  k === "referenced" || k.startsWith("referenced:");

/** What other issues' words said on a line is taken back, as when each of them is deleted. */
function dropQuotes(context: Ctx.Context, key: string, t: number): void {
  const row = SlotsSql.select(context.sql, key);
  if (row === undefined) return;
  WakeSql.forgetSeen(context.sql, key, isQuote);
  const line = SlotsSql.selectLine(context.sql, key);
  const names = [row.seen, row.now, line?.said ?? "{}"]
    .flatMap((held) => Object.keys(SlotsSql.heldOf(held)))
    .filter(isQuote);
  if (names.length === 0) return;
  rewriteKey(
    context,
    key,
    {
      v: Number.MAX_SAFE_INTEGER,
      now: Object.fromEntries(names.map((k) => [k, ""])),
      was: {},
    },
    null,
    t,
  );
}

/** The pushes waiting for an unread line say what it says now. */
function pushAsItStands(context: Ctx.Context, key: string): void {
  const thread = ThreadsSql.getByKey(context.sql, key);
  if (thread === undefined || thread.change === null) return;
  PushOps.rewrite(context, {
    threadId: thread.threadId,
    key,
    repo: thread.repo,
    subject: thread.subject,
    reason: thread.reason,
    change: thread.change,
    actor: thread.actor,
    at: thread.updatedAt,
  });
}

/** Whether a line's item is the one facet `k` made: a written text by its id, else as `held` says it. */
function sameText(
  k: string,
  held: Held[string] | undefined,
): (c: Inbox.Change) => boolean {
  if (k.startsWith(WROTE)) {
    const [, what, id] = k.split(":");
    return (c) => c.kind === "wrote" && c.what === what && c.id === Number(id);
  }
  const made =
    held === undefined
      ? undefined
      : changeOf(changeFor(k, "", held[0], held[2], undefined, held[3]));
  const text = made === undefined ? undefined : JSON.stringify(made);
  return (c) => JSON.stringify(c) === text;
}

/** A slot that fired with a net change: what the thread, the channel and every push say. */
interface Settled {
  readonly threadId: number;
  readonly key: string;
  readonly repo: Inbox.RepoRef | null;
  readonly subject: Inbox.Subject;
  readonly reason: string;
  readonly change: Inbox.NetChange;
  readonly actor: Inbox.ActorRef | null;
  readonly at: number;
}

/**
 * An approval given: what was asked is over, so it takes the ask back from a line nobody has read, and
 * is no news to whoever had.
 */
const isApproved = (k: string, now: Held): boolean =>
  k.startsWith(APPROVAL) && now[k]?.[0] === "";

/** The thread's reason: the most pressing reason among the facets that changed. */
function reasonOf(seen: Held, now: Held): string {
  let best: string | undefined;
  for (const k of differing(seen, now)) {
    if (isApproved(k, now)) continue;
    const r = now[k]?.[2];
    if (r !== undefined && (best === undefined || rank(r) < rank(best)))
      best = r;
  }
  return best ?? "subscribed";
}

const branchName = (ref: string): string =>
  ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;

function watchTitle(
  paths: readonly string[],
  total: number,
  ref: string,
): string {
  const more = total - 1;
  return (
    (paths[0] ?? "Watched files") +
    (more > 0 ? " and " + String(more) + " more" : "") +
    " changed on " +
    branchName(ref)
  );
}

function watchUrl(repoId: number, before: string, after: string): string {
  return before === ZERO_OID
    ? "/repos/" + String(repoId) + "/commits/" + after
    : "/repos/" + String(repoId) + "/compare/" + before + "..." + after;
}

/**
 * Fire one settled slot: compare, then drop, fold or ring. What to send when it rang. Call inside a
 * transaction.
 */
function fireSlot(
  context: Ctx.Context,
  key: string,
  t: number,
  who: Who = NO_ONE,
  others = false,
  stands: StandsOf = () => undefined,
): Settled | undefined {
  const sql = context.sql;
  const row = SlotsSql.select(sql, key);
  if (row === undefined || row.due === null) return undefined;
  const subject0 = subjectOf(parseText(row.subject));
  if (subject0 === undefined) {
    // A slot whose subject doesn't read is refused, not retried.
    SlotsSql.drop(sql, key);
    AsksSql.forget(sql, key);
    return undefined;
  }
  const seen = SlotsSql.heldOf(row.seen);
  const now = SlotsSql.heldOf(row.now);
  const acc = stored(row.watch, watchMatchOf);
  const change = netChange(seen, now, acc, stored(row.by, idsOf) ?? []);
  const thread = ThreadsSql.selectByKey(sql, key);
  // Unread and not yet heard: later changes fold in. An agent that acknowledged it has heard it,
  // opened or not, so what came since is a ring of its own.
  const open =
    thread !== undefined &&
    thread.unread === 1 &&
    thread.done === 0 &&
    !(row.heard === 1 && isAgentId(context.entity.accountId));
  if (change.items.length === 0) {
    SlotsSql.settleNothing(sql, key, t);
    AsksSql.forget(sql, key);
    PushSql.count(sql, { nil: 1 }, t);
    if (open) ThreadsSql.withdraw(sql, key);
    return undefined;
  }
  const repo = stored(row.repo, repoRefOf) ?? null;
  let subject = subject0;
  let match: Inbox.WatchMatch | null = null;
  if (acc !== undefined) {
    const was =
      open && thread.watch !== null
        ? stored(thread.watch, watchMatchOf)
        : undefined;
    const base: Inbox.WatchMatch = {
      ...acc,
      // Where the principal last saw it: the range facet's start, else an unread thread's own.
      before: seen.range?.[0] ?? was?.before ?? acc.before,
      after: now.range?.[0] ?? acc.after,
    };
    match =
      was === undefined ? base : widen({ ...was, before: base.before }, base);
    // Only the files still not as they were, when the facets say them.
    const keys = differing(seen, now);
    const files = keys.filter((k) => k.startsWith("path:"));
    if (files.length > 0 && !keys.includes("range") && !keys.includes("rest")) {
      const paths = files.map((k) => k.slice("path:".length));
      match = {
        ...match,
        paths: paths.slice(0, NAMED_PATHS),
        total: paths.length,
      };
    }
    const m = match;
    const globs =
      repo === null
        ? undefined
        : WatchesSql.select(sql, { repoId: repo.repoId, watchId: m.watchId })
            ?.paths;
    change.items = change.items.map((c) =>
      c.kind === "range"
        ? {
            kind: "range",
            from: m.before,
            to: m.after,
            paths: m.paths,
            total: m.total,
            ...(globs === undefined ? {} : { globs }),
          }
        : c,
    );
    subject = {
      ...subject,
      title: watchTitle(m.paths, m.total, m.ref),
      url:
        repo === null ? subject.url : watchUrl(repo.repoId, m.before, m.after),
    };
  }
  const actor = stored(row.actor, actorOf) ?? null;
  change.items = change.items.map((c) => {
    if (c.kind !== "wrote") return c;
    const from = stands(c.by);
    // Words somebody else changed don't carry the weight of the agent's person.
    return from === undefined || (from === "your_person" && c.changed === true)
      ? c
      : { ...c, from };
  });
  const reason = reasonOf(seen, now);
  const write: ThreadsSql.ThreadWrite = {
    key,
    repo,
    subject,
    reason,
    at: row.at,
    actor,
    relation: who.relation,
    role: who.role,
    retiredMentionId: row.retiredMentionId,
    retiredMentionAt: row.retiredMentionAt,
    watch: match,
  };
  const settled: Inbox.NetChange = {
    by: change.by,
    items: change.items,
    text: change.text,
  };
  // Added to a line of its own it hasn't heard yet, what others ask for goes with that.
  const was = AsksSql.select(sql, key);
  if (was !== undefined) {
    if (others && !(open && was.outside === 0)) AsksSql.hold(sql, key);
    else AsksSql.forget(sql, key);
  }
  // Until it's read, a thread folds later changes in silently. It rings again only when
  // a request rises; a goal never folds (it's the session's instruction now), nor does what an agent asks its person: its
  // Account says when that's news, and sends the rest quiet (githost#918).
  const folds = reason !== "goal" && reason !== "permission_ask";
  if (open && folds && rank(reason) >= rank(thread.reason)) {
    ThreadsSql.fold(sql, write);
    SlotsSql.settleFold(sql, key, t, JSON.stringify(settled));
    pushAsItStands(context, key);
    PushSql.count(sql, { fold: 1 }, t);
    return undefined;
  }
  const threadId = ThreadsSql.ring(sql, write);
  if (match !== null && !open && repo !== null)
    WatchesSql.rang(
      sql,
      { repoId: repo.repoId, watchId: match.watchId },
      row.at,
    );
  SlotsSql.settleRing(
    sql,
    key,
    t,
    hashOf(tokenOf(now)),
    JSON.stringify(settled),
    row.reach === "list",
  );
  // Only watched: it's in their notifications, and neither a session nor a phone is told.
  if (row.reach === "list") return undefined;
  return {
    threadId,
    key,
    repo,
    subject,
    reason,
    change: settled,
    actor,
    at: row.at,
  };
}

/** A net change as built (its range items rewritten for a watch before it's stored). */
interface BuiltChange {
  readonly by: readonly number[];
  items: Inbox.Change[];
  readonly text: string;
}

/** The longest someone's words run in the plain line: the rest is on the subject's page. */
const WORDS_SAID = 200;

/** Words on one line, cut to fit the plain line. */
function flatWords(s: string): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length <= WORDS_SAID
    ? '"' + one + '"'
    : '"' + one.slice(0, WORDS_SAID - 1).trimEnd() + '…"';
}

/** The net change between what was seen and what is now, facet by facet. */
function netChange(
  seen: Held,
  now: Held,
  watch: Inbox.WatchMatch | undefined,
  by: readonly number[],
): BuiltChange {
  const items: Inbox.Change[] = [];
  const keys = differing(seen, now);
  // A watch's files: the paths still not as they were, as one range change.
  const files = keys.filter((k) => k.startsWith("path:"));
  if (files.length > 0 && !keys.includes("range") && !keys.includes("rest"))
    items.push({
      kind: "range",
      from: watch?.before ?? "",
      to: watch?.after ?? "",
      paths: files.map((k) => k.slice("path:".length)).slice(0, NAMED_PATHS),
      total: files.length,
    });
  else if (keys.includes("rest") && !keys.includes("range"))
    items.push({
      kind: "range",
      from: watch?.before ?? "",
      to: watch?.after ?? "",
      paths: watch?.paths ?? [],
      total: watch?.total ?? 0,
    });
  // However many workflows wait, it's one ask: the pull request's page approves each.
  if (keys.some((k) => k.startsWith(APPROVAL) && !isApproved(k, now)))
    items.push({ kind: "approval_requested" });
  for (const k of keys) {
    if (k.startsWith("path:") || k === "rest" || k.startsWith(APPROVAL))
      continue;
    const c = changeFor(
      k,
      seen[k]?.[0] ?? "",
      now[k]?.[0] ?? "",
      now[k]?.[2] ?? "",
      watch,
      now[k]?.[3],
    );
    // One that said there that it needs an answer comes with its mention, and may not be who named the owner last.
    const asker =
      k === "mention" &&
      keys.includes(Asks.ANSWER) &&
      Asks.awaited(now) !== undefined
        ? now[Asks.ANSWER]?.[3]
        : undefined;
    if (c !== undefined)
      items.push(
        c.kind === "mentioned" && asker !== undefined ? { ...c, asker } : c,
      );
  }
  return { by, items, text: lineOf(items) };
}

/**
 * The changes as one plain line. What was written goes in the items alone: who wrote it is a login
 * only the front can name.
 */
const lineOf = (items: readonly Inbox.Change[]): string =>
  items.flatMap((c) => (c.kind === "wrote" ? [] : [say(c)])).join(", ");

function changeFor(
  k: string,
  from: string,
  to: string,
  reason: string,
  watch: Inbox.WatchMatch | undefined,
  actor: number | undefined,
): Inbox.Change | undefined {
  const whose = actor === undefined ? {} : { by: actor };
  switch (k) {
    case "assigned":
      return { kind: "assigned", on: to === "1", ...whose };
    case "review":
      return { kind: "review_requested", on: to === "1" };
    case "comments": {
      // Only comments added are news.
      const count = Number(to) - (from === "" ? 0 : Number(from));
      return count > 0 ? { kind: "comments", count } : undefined;
    }
    case "mention":
      // A team's mention names no one of it.
      return { kind: "mentioned", ...(reason === "mention" ? whose : {}) };
    // Comes with its mention, which says it.
    case Asks.ANSWER:
      return undefined;
    case "referenced":
      return referencedOf(to);
    case "unblocked":
      return unblockedOf(to);
    case "title":
    case "body":
    case "labels":
    case "milestone":
      return { kind: "edited", field: k };
    case "state":
      return {
        kind: "state",
        to: to === "closed" || to === "merged" ? to : "open",
        // As slots-sql.ts MERGED reads it, which wakes a sleeping agent for it.
        ...(to === "merged" && reason === "state_change"
          ? { own: true as const }
          : {}),
      };
    case "draft":
      return { kind: "draft", on: to === "1" };
    case "base":
      return { kind: "base", to };
    case "approved":
      return { kind: "reviewed", verdict: "approved" };
    case "changes":
      return { kind: "reviewed", verdict: "changes_requested" };
    case "reviewed":
      return { kind: "reviewed", verdict: "commented" };
    case "conflict":
      return { kind: "conflict", base: to };
    case "merge_off:auto_merge":
      return { kind: "merge_off", what: "auto_merge", by: to };
    case "merge_off:queue":
      return { kind: "merge_off", what: "queue", by: to };
    case "head":
      return { kind: "head", from, to };
    case "range":
      return {
        kind: "range",
        from,
        to,
        paths: watch?.paths ?? [],
        total: watch?.total ?? 0,
      };
    case "top":
      return { kind: "next", on: to === "1" };
    case "goal":
      return { kind: "goal", to };
    case "message":
      return { kind: "message", text: to };
    case "done": {
      const done = doneOf(parseText(to));
      return done === undefined
        ? { kind: "event", reason }
        : { kind: "done", ...done };
    }
    default:
      if (k.startsWith("said:")) return saidOf(k.slice("said:".length), to);
      if (k.startsWith("referenced:")) return referencedOf(to);
      if (k.startsWith("wrote:")) return wroteOf(k, to);
      // A mention with no state of its own (its event is its facet) says what a mention facet does.
      if (reason === "mention" || reason === "team_mention")
        return { kind: "mentioned" };
      return { kind: "event", reason };
  }
}

/**
 * A reference's facet, written by notify-state.ts from the cross_referenced event's payload: under
 * `referenced:<source>` (one per naming text), or the plain `referenced` of a line stored before.
 */
function referencedOf(value: string): Inbox.Change | undefined {
  if (value === "") return undefined;
  const v: unknown = JSON.parse(value);
  const ref =
    typeof v === "object" && v !== null
      ? changeOf({ ...v, kind: "referenced" })
      : undefined;
  return ref?.kind === "referenced" ? ref : undefined;
}

/** An unblocked facet's value, written by notify-state.ts from the issues.unblocked event's payload. */
function unblockedOf(value: string): Inbox.Change | undefined {
  if (value === "") return undefined;
  const v: unknown = JSON.parse(value);
  const c =
    typeof v === "object" && v !== null
      ? changeOf({ ...v, kind: "unblocked" })
      : undefined;
  return c?.kind === "unblocked" ? c : undefined;
}

/** A `said:<hook>` facet's value: what set the hook off, a line, then its words. */
function saidOf(hook: string, value: string): Inbox.Change {
  const i = value.indexOf("\n");
  return i < 0
    ? { kind: "said", hook, on: null, text: value }
    : {
        kind: "said",
        hook,
        on: i === 0 ? null : value.slice(0, i),
        text: value.slice(i + 1),
      };
}

const short = (oid: string): string => oid.slice(0, 7);

const VERDICT: Readonly<
  Record<Extract<Inbox.Change, { kind: "reviewed" }>["verdict"], string>
> = {
  approved: "approved",
  changes_requested: "changes requested",
  commented: "reviewed",
};

/** One change as the agents' plain line says it. */
function say(c: Inbox.Change): string {
  switch (c.kind) {
    case "assigned":
      return c.on ? "assigned to you" : "unassigned from you";
    case "review_requested":
      return c.on ? "review requested" : "review request removed";
    case "approval_requested":
      return "workflow runs wait for your approval";
    case "comments":
      return c.count === 1 ? "1 comment" : String(c.count) + " comments";
    case "mentioned":
      return "mentioned you";
    case "referenced":
      if (c.from === "private")
        return "mentioned in a private repository (the issue shows where, to those who read it)";
      if (c.from === "unchecked")
        return "mentioned in a repository that couldn't be checked just now";
      return (
        "mentioned in " +
        (c.from === "here" ? "" : "another repository's ") +
        "#" +
        String(c.number) +
        ' "' +
        c.title +
        '"' +
        (c.words === "" ? "" : ": " + flatWords(c.words))
      );
    case "unblocked":
      return (
        "Nothing blocks this now: #" +
        String(c.number) +
        (c.how === "closed" ? " closed" : " no longer blocks it")
      );
    case "edited":
      return c.field + " edited";
    case "state":
      return c.to === "open" ? "reopened" : c.to;
    case "draft":
      return c.on ? "back to draft" : "ready for review";
    case "base":
      return "now merges into " + c.to;
    case "reviewed":
      return VERDICT[c.verdict];
    case "conflict":
      return (
        "it can't be merged: it conflicts with " +
        c.base +
        ". Nobody else mends that: bring your branch up to date with it"
      );
    case "merge_off":
      return c.what === "auto_merge"
        ? "auto-merge turned off when " + c.by + " stopped you"
        : "taken out of the merge queue when " + c.by + " stopped you";
    case "head":
      return "new commits " + short(c.from) + ".." + short(c.to);
    case "range":
      return (
        (c.total === 1 ? "1 path" : String(c.total) + " paths") +
        " changed " +
        short(c.from) +
        ".." +
        short(c.to)
      );
    case "next":
      return c.on ? "you're next" : "no longer next";
    case "goal":
      return c.to === "" ? "goal cleared" : "goal: " + c.to;
    case "message":
      return "message";
    case "wrote":
      return flatWords(c.words);
    case "said":
      return (
        "the mod " + c.hook + (c.on === null ? "" : ", " + c.on) + ": " + c.text
      );
    case "done":
      return doneWords(c, []);
    case "event":
      return c.reason.replace(/_/g, " ");
  }
}

// ---- slots/settle ----

/** A line's actor as the agent sees them: relation and role, or nulls. */
interface Who {
  readonly relation: Inbox.Relation | null;
  readonly role: Role | null;
}

const NO_ONE: Who = { relation: null, role: null };

const WRITES: readonly Role[] = ["write", "maintain", "admin"];
const writes = (role: Role | undefined): boolean =>
  role !== undefined && WRITES.includes(role);

/** One settle turn's Tenant call: which repositories and accounts, and what it answered. */
interface Turn {
  readonly tenantId: number;
  readonly repos: Set<number>;
  readonly accounts: Set<number>;
  roles: Map<string, Role> | "failed";
}

/**
 * When to ask again about a line the account can't read, or null to give it up. Someone may be
 * assigned an issue, or mentioned, before they're given the repository, and nothing tells an Inbox
 * when they are: a grant, a team, a membership, the repository opening up. So a line addressed to
 * them waits as long again as it has waited, for HOLD_MS, and is heard at most that late. Until then
 * it's no thread: nothing lists or counts it. What they only followed is dropped, as ever.
 */
function heldUntil(r: SlotsSql.DueRow, t: number): number | null {
  const { reason } = r;
  const firstAt = r.firstAt ?? 0;
  const last = firstAt + HOLD_MS;
  return isReason(reason) && addressed(reason) && t < last
    ? Math.min(t + Math.max(RETRY_MS, t - firstAt), last)
    : null;
}

/**
 * A thread whose repository the account can't read now leaves the list and the count. Access can come
 * back (a team put right, a repository opened again), and what it said may never have been read. So a
 * line addressed to them that's unread is held as one they can't read yet is (heldUntil), and told anew
 * once they can. What's asked of them until it's answered keeps its place in what's ready, which asks who
 * may read it itself. The rest is dropped. In a transaction.
 */
function setAside(context: Ctx.Context, threadId: number, t: number): void {
  const { sql } = context;
  const thread = ThreadsSql.selectById(sql, threadId);
  if (thread === undefined || thread.done !== 0) return;
  const { key } = thread;
  ThreadsSql.done(sql, threadId);
  AsksSql.forget(sql, key);
  const row = SlotsSql.select(sql, key);
  if (row === undefined) return;
  const { reason } = row;
  if (
    thread.unread === 1 &&
    isReason(reason) &&
    addressed(reason) &&
    hasRoom(sql, key)
  ) {
    SlotsSql.holdAgain(sql, key, t + RETRY_MS, t);
    settleAt(sql, t + RETRY_MS);
  } else if (row.ask === null) SlotsSql.drop(sql, key);
}

/** Whether one more line may be held. */
function hasRoom(sql: Ctx.Context["sql"], key: string): boolean {
  const held = SlotsSql.countHeld(sql, key);
  return held.all < MAX_HELD && held.here < MAX_HELD_REPO;
}

const pairKey = (repoId: number, accountId: number): string =>
  String(repoId) + ":" + String(accountId);

/**
 * Who's asking on a line: the agent's person, an agent above it, a teammate (both write the
 * repository), or a reader. Null on a person's Inbox, for a line with no actor, and for one with
 * neither a repository nor a place in the chain.
 */
function whoOf(
  chain: Inbox.Chain | undefined,
  self: number,
  actor: Inbox.ActorRef | undefined,
  repo: Inbox.RepoRef | undefined,
  roles: ReadonlyMap<string, Role>,
): Who {
  const actorId = actor?.accountId;
  if (chain === undefined || actorId === undefined) return NO_ONE;
  const role =
    repo === undefined
      ? null
      : (roles.get(pairKey(repo.repoId, actorId)) ?? null);
  if (actorId === chain.owner) return { relation: "person", role };
  if (chain.chain.includes(actorId)) {
    if (isAgentId(actorId)) return { relation: "tree", role };
    // Who an organization's agent's chain starts from made it, and may have left since: the chain
    // doesn't say. A message was let in by asking the organization. On a line, a role in one of the
    // organization's repositories says they're still there; anything less isn't taken for it.
    if (repo === undefined || (repo.tenantId === chain.owner && role !== null))
      return { relation: "person", role };
  }
  // A message: an agent of another owner is told from one of its own.
  if (repo === undefined)
    return actor?.ownerId !== null && actor?.ownerId !== chain.owner
      ? { relation: "reader", role: null }
      : NO_ONE;
  const teammate =
    writes(role ?? undefined) && writes(roles.get(pairKey(repo.repoId, self)));
  return { relation: teammate ? "teammate" : "reader", role };
}

/** How an account that wrote something stands (Inbox.WriterStands). */
type StandsOf = (accountId: number) => Inbox.WriterStands | undefined;

/**
 * How whoever wrote on a line stands to the agent told of it (githost#415). It goes by the writer's own
 * role: `relation` calls someone a reader where the agent itself can't write, a repository's own admin
 * among them. Nothing for an account that wasn't `asked` about, or for githost's own (a mod, a job).
 */
function standsOf(
  chain: Inbox.Chain | undefined,
  self: number,
  repo: Inbox.RepoRef | undefined,
  {
    asked,
    roles,
  }: {
    readonly asked: ReadonlySet<number>;
    readonly roles: ReadonlyMap<string, Role>;
  },
): StandsOf {
  return (accountId) => {
    if (chain === undefined || repo === undefined || accountId === self)
      return undefined;
    const actor = { accountId, kind: "User", ownerId: null } as const;
    const { relation, role } = whoOf(chain, self, actor, repo, roles);
    if (relation === "person") return "your_person";
    return relation === "tree" ||
      accountId <= 0 ||
      !asked.has(accountId) ||
      writes(role ?? undefined)
      ? undefined
      : "cannot_write";
  };
}

/** The writers whose words a line would quote, the newest QUOTED: what the plugin shows. */
function quoted(r: SlotsSql.DueRow): ReadonlySet<number> {
  const now = SlotsSql.heldOf(r.now);
  const wrote = differing(SlotsSql.heldOf(r.seen), now)
    .flatMap((k) =>
      k.startsWith(WROTE) ? (wroteOf(k, now[k]?.[0] ?? "") ?? []) : [],
    )
    .toSorted((a, b) => a.at - b.at);
  return new Set(wrote.slice(-QUOTED).map((w) => w.by));
}

/** The plugin's SAID_SHOWN: a writer of more than the last of these is asked about for nothing. */
const QUOTED = 3;

/**
 * Whether only others asked for a line: no one in the agent's tree, and no one who writes a
 * repository it has a role in too (without that, anyone could ask from a repository of their own).
 * A person in an organization's agent's chain may have left it, so on a line their role says they
 * haven't, as in whoOf; a message was let in by asking the organization. What only others asked for
 * starts no turn unless a budget covers the agent: they'd spend its owner's money without limit.
 */
function onlyOthers(
  chain: Inbox.Chain | undefined,
  self: number,
  ask: AsksSql.Ask | undefined,
  repo: Inbox.RepoRef | undefined,
  roles: ReadonlyMap<string, Role>,
): boolean {
  if (ask === undefined || chain === undefined) return false;
  if (ask.pending.includes(OWN)) return false;
  // Nothing since it settled: a change that came while it was being heard, judged then.
  if (ask.pending.length === 0) return ask.outside > 0;
  if (repo === undefined)
    return !ask.pending.some((id) => chain.chain.includes(id));
  const roleOf = (id: number): Role | undefined =>
    roles.get(pairKey(repo.repoId, id));
  return !ask.pending.some(
    (id) =>
      (chain.chain.includes(id) &&
        repo.tenantId === chain.owner &&
        roleOf(id) !== undefined) ||
      (roleOf(self) !== undefined && writes(roleOf(id))),
  );
}

/**
 * Fire the slots due now, at most SETTLE_TURN, earliest first. A slot needs the turn's Tenant call
 * when its repository isn't public (is it still read?) or when it's an agent's line with an actor
 * (who's asking). The call goes to the earliest such slot's Tenant, for as many of that Tenant's
 * slots as its bounds hold; the rest wait for the successor, due at once. A failed call is recorded
 * on its slots with a backoff; it never throws.
 */
async function settle(access: Queue.ReceiveAccess<Ctx.Context>): Promise<void> {
  const context = access.context;
  const { sql, storage } = context;
  const start = context.ports.now();
  const self = context.entity.accountId;
  const chain = ChainSql.select(sql);
  const due = SlotsSql.due(sql, start, SETTLE_TURN);
  // A line that wakes an agent takes along what still settles: each turn costs its person, and a merge that answers a
  // watch, or closes an issue, is one thing to hear and not two a minute apart (githost#1019).
  if (chain !== undefined && due.some((r) => wakes(r.reason)))
    due.push(
      ...SlotsSql.settling(
        sql,
        start,
        start + SETTLE_CEILING_MS,
        SETTLE_TURN - due.length,
      ),
    );
  // Whether the account must read the repository for the line to reach it. An invitation is to a
  // repository they don't read yet, and only the inviting Tenant sends one (/deliver is repo's and
  // auth's): it's what lets them in, so it never waits for access. Only the invitation itself, so
  // nothing richer that comes to carry the reason skips the hold.
  // An agent's own role there is about its access too: taken away, it no longer reads the repository,
  // and it held the role, so the name is nothing new to it (githost#686). Only the notice the Tenant
  // writes of it (reach-agent-told-ops.ts), so nothing else that carries the reason skips the hold.
  const invitation = (r: SlotsSql.DueRow): boolean => {
    const type = r.key.split("|")[1] ?? "";
    return (
      (r.reason === "invitation" && INVITATION_TYPES.has(type)) ||
      (r.reason === "role" && ROLE_TYPES.has(type))
    );
  };
  const checked = (r: SlotsSql.DueRow): Inbox.RepoRef | undefined => {
    // A retired agent has lost its access, and nobody reads its Inbox. What it keeps is for whoever stands in,
    // whose own Inbox asks whether they may read it (heir/handoff-ops.ts, githost#1174).
    if (context.entity.retiredAt !== null) return undefined;
    const repo = stored(r.repo, repoRefOf);
    return repo !== undefined &&
      repo.visibility !== "public" &&
      r.admin === 0 &&
      !invitation(r)
      ? repo
      : undefined;
  };
  const actorIdOf = (r: SlotsSql.DueRow): number | undefined =>
    stored(r.actor, actorOf)?.accountId;
  const asks = (r: SlotsSql.DueRow): Inbox.RepoRef | undefined => {
    const repo = stored(r.repo, repoRefOf);
    if (repo === undefined) return undefined;
    if (checked(r) !== undefined) return repo;
    return chain !== undefined &&
      (actorIdOf(r) !== undefined || AsksSql.select(sql, r.key) !== undefined)
      ? repo
      : undefined;
  };
  // The turn: the earliest asking slot's Tenant, and what of it fits one call.
  let turn: Turn | undefined;
  const inTurn = new Set<string>();
  for (const r of due) {
    const repo = asks(r);
    if (repo === undefined) continue;
    turn ??= {
      tenantId: repo.tenantId,
      repos: new Set(),
      accounts: new Set([self]),
      roles: new Map(),
    };
    if (repo.tenantId !== turn.tenantId) continue;
    const actorId = actorIdOf(r);
    const pending = AsksSql.select(sql, r.key)?.pending ?? [];
    const repos = new Set(turn.repos).add(repo.repoId);
    const accounts = new Set(turn.accounts);
    if (chain !== undefined && actorId !== undefined) accounts.add(actorId);
    for (const id of pending) if (id !== OWN) accounts.add(id);
    if (
      repos.size > Reach.MAX_ROLES_REPOS ||
      accounts.size > Reach.MAX_ROLES_ACCOUNTS
    )
      continue;
    turn.repos.add(repo.repoId);
    for (const a of accounts) turn.accounts.add(a);
    inTurn.add(r.key);
  }
  // Whom the lines quote, in what room is left: a line never waits for them (githost#415).
  if (turn !== undefined && chain !== undefined)
    for (const r of due) {
      if (!inTurn.has(r.key)) continue;
      for (const id of quoted(r))
        if (id > 0 && turn.accounts.size < Reach.MAX_ROLES_ACCOUNTS)
          turn.accounts.add(id);
    }
  if (turn !== undefined)
    try {
      const answer = await context.ports.tenant.roles(turn.tenantId, {
        repos: [...turn.repos],
        accounts: [...turn.accounts],
        // An agent another agent made reads what its maker does, wherever its home is.
        ...(chain === undefined
          ? {}
          : {
              chains: [{ accountId: self, chain: ChainSql.linksOf(chain) }],
            }),
        // Held by a grant, a team or membership: that a repository is public says nothing about who's
        // asking, and who has left an organization still reads its public ones.
        granted: true,
      });
      const roles = new Map<string, Role>();
      for (const x of answer.roles)
        roles.set(pairKey(x.repoId, x.accountId), x.role);
      turn.roles = roles;
    } catch (error) {
      console.warn(
        failureLine("inbox settle: the Tenant's roles call failed", error),
      );
      turn.roles = "failed";
    }
  const t = context.ports.now();
  storage.transactionSync(() => {
    const fired: Settled[] = [];
    for (const r of due) {
      const repo = asks(r);
      let roles: ReadonlyMap<string, Role> = new Map();
      if (repo !== undefined) {
        // Another Tenant's, or past the call's bounds: the successor's turn.
        if (turn === undefined || !inTurn.has(r.key)) continue;
        if (turn.roles === "failed") {
          SlotsSql.retry(
            sql,
            r.key,
            t + Math.min(RETRY_MS * 2 ** r.attempts, SETTLE_CEILING_MS),
          );
          continue;
        }
        roles = turn.roles;
        if (
          checked(r) !== undefined &&
          !roles.has(pairKey(repo.repoId, self))
        ) {
          const again = heldUntil(r, t);
          if (again === null || !hasRoom(sql, r.key)) {
            SlotsSql.drop(sql, r.key);
            AsksSql.forget(sql, r.key);
          } else SlotsSql.hold(sql, r.key, again);
          continue;
        }
      }
      // Muted while it waited (by any path): dropped, as unreadable is.
      const repoId = stored(r.repo, repoRefOf)?.repoId ?? null;
      if (!isAnswer(r.reason) && MutesSql.isMuted(sql, r.key, repoId, t)) {
        SlotsSql.drop(sql, r.key);
        AsksSql.forget(sql, r.key);
        continue;
      }
      const who = whoOf(chain, self, stored(r.actor, actorOf), repo, roles);
      const others = onlyOthers(
        chain,
        self,
        AsksSql.select(sql, r.key),
        stored(r.repo, repoRefOf),
        roles,
      );
      const out = fireSlot(
        context,
        r.key,
        t,
        who,
        others,
        standsOf(chain, self, repo, {
          asked: turn?.accounts ?? new Set(),
          roles,
        }),
      );
      if (out !== undefined) fired.push(out);
    }
    if (fired.length > 0) {
      PushSql.count(sql, { delivered: fired.length }, t);
      PushOps.queue(context, fired, t);
    }
    // What waits may wake the agent: judged after every turn, fired or folded, unless a channel is
    // open to hear it (its close judges).
    if (due.length > 0)
      WakeOps.settled(context, t, openSockets(context.state).length > 0);
  });
  await offer(context, t, SETTLE_ROLE_CALLS);
  storage.transactionSync(() => {
    const next = SlotsSql.nextDue(sql);
    // What its repositories kept back goes to an open channel when its wait ends.
    const wait =
      openSockets(context.state).length > 0
        ? SlotsSql.nextWaitEnd(sql, t)
        : null;
    const at = Math.min(next ?? Infinity, wait ?? Infinity);
    if (at === Infinity) return;
    // A turn that asked no Tenant says nothing of whether the one that didn't answer does now.
    const asked = turn === undefined ? "still" : undefined;
    settleAt(sql, Math.max(at, t), turn?.roles === "failed" ? true : asked);
  });
}

// ---- the agents' channel ----

/** How long a session may hold a delivery (handed.ts) before it's offered again unacked. */
const LEASE_MS = 120_000;

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;

/**
 * A delivery's id: its lines, each the last 8 hex digits of its key and ring's hash and the last 4 of
 * what it said's, in order of themselves, whatever order they were read in. So an acknowledgment finds
 * its lines among the Inbox's unacknowledged ones with nothing kept of the delivery, and the same lines
 * offered again carry the same id. It's read within one Inbox and guards nothing, and it's computed
 * inside the hand-over's transaction, so a synchronous hash does where crypto.subtle couldn't.
 */
const deliveryIdOf = (rows: readonly SlotsSql.ReadyRow[]): string =>
  rows
    .map((r) => ringId(r) + saidId(SlotsSql.heldOf(r.said)))
    .toSorted()
    .join("");

const RING_DIGITS = 8;
const SAID_DIGITS = 4;

const ringId = (r: { readonly key: string; readonly fired: string }): string =>
  hashOf(Handed.nameOf(r)).slice(-RING_DIGITS);

const saidId = (said: Held): string =>
  hashOf(tokenOf(said)).slice(-SAID_DIGITS);

/** A delivery's lines as its id names them: each ring's hash, and the hash of what it said. */
function linesOfId(id: string): ReadonlyMap<string, string> {
  const lines = new Map<string, string>();
  const width = RING_DIGITS + SAID_DIGITS;
  for (let i = 0; i + width <= id.length; i += width)
    lines.set(
      id.slice(i, i + RING_DIGITS),
      id.slice(i + RING_DIGITS, i + width),
    );
  return lines;
}

/** 64-bit FNV-1a, in hex. A ring's token is one too: it's only compared, and the words it's of are
 * somebody's, who may take them back. */
function hashOf(text: string): string {
  let h = FNV_OFFSET;
  for (const byte of new TextEncoder().encode(text))
    h = BigInt.asUintN(64, (h ^ BigInt(byte)) * FNV_PRIME);
  return h.toString(16).padStart(16, "0");
}

/** Whether a ready line starts a turn at once: it's ready for the agent, or asks it to look now, and wasn't only sent. */
const startsTurn = (r: SlotsSql.ReadyRow): boolean =>
  r.waits === 0 && r.reach !== "send" && (r.reach === "now" || wakes(r.reason));

/**
 * How long a settled line goes as it is: settling asked about its repository, and a read may rest on
 * an answer for up to a minute (ARCHITECTURE.md). A line that waited longer is asked about again.
 */
const FRESH_MS = 60_000;

/**
 * How far a count of what's ready goes: one delivery's lines and the next one's. Past that a reader
 * learns only that the next delivery is full, and counting further would read the whole backlog.
 */
const COUNTED = 2 * DELIVERY_LINES;

/**
 * How many are ready within the scope and in no session's hands, counted to COUNTED at most: with those
 * that wait for a turn (`all`), or without.
 */
function countReady(
  context: Ctx.Context,
  t: number,
  scope: Inbox.Scope | null,
  all: boolean,
): number {
  const handed = Handed.names(context, t);
  let n = 0;
  for (const lane of all
    ? [SlotsSql.LANE.now, SlotsSql.LANE.waits]
    : [SlotsSql.LANE.now])
    if (n < COUNTED)
      n += SlotsSql.countReady(
        context.sql,
        t,
        handed,
        scope,
        lane,
        COUNTED - n,
      );
  return n;
}

/** A waiting line the Tenants were asked about: what it held then, and the answers. */
interface Cleared {
  readonly fired: string;
  readonly now: string;
  readonly access: ReadonlyMap<number, Access>;
}

/**
 * What goes now of the ready lines `may` lets go, at most DELIVERY_LINES: one that waits for a turn
 * goes last, and only beside one that starts it (or when one is starting anyway, `turn`), so those
 * are read only then. `all`: they were.
 */
function going(
  context: Ctx.Context,
  t: number,
  scope: Inbox.Scope | null,
  turn: boolean,
  may: (r: SlotsSql.ReadyRow) => boolean = () => true,
): {
  readonly rows: readonly SlotsSql.ReadyRow[];
  readonly all: boolean;
  /** How many it read, those that may not go counted: under DELIVERY_LINES, there are no others. */
  readonly read: number;
} {
  const { sql } = context;
  const handed = Handed.names(context, t);
  const read = SlotsSql.ready(
    sql,
    t,
    handed,
    DELIVERY_LINES,
    scope,
    SlotsSql.LANE.now,
  );
  const first = read.filter(may);
  const all = turn || first.some(startsTurn);
  if (!all) return { rows: first, all, read: read.length };
  const rest = SlotsSql.ready(
    sql,
    t,
    handed,
    DELIVERY_LINES - read.length,
    scope,
    SlotsSql.LANE.waits,
  );
  return {
    rows: [...first, ...rest.filter(may)],
    all,
    read: read.length + rest.length,
  };
}

/** The repositories to ask about before the line goes: none for a fresh one, or one about none. */
function askedOf(
  context: Ctx.Context,
  r: SlotsSql.ReadyRow,
  t: number,
): readonly number[] {
  if (t - r.updatedAt <= FRESH_MS) return [];
  const thread = ThreadsSql.getByKey(context.sql, r.key);
  if (thread === undefined) return [];
  const repos = ThreadsNamed.reposOf(thread);
  // A site administrator reads the line's own repository without a role there, as settling has it.
  return r.admin === 0
    ? repos
    : repos.filter((id) => id !== thread.repo?.repoId);
}

/**
 * Ask who reads the repositories of the lines about to go that settled a while ago, all in one round
 * of the directory's call and at most `most` Tenant calls, before they're handed over (in one transaction). One in a repository
 * the agent has no role in is dropped, as settling drops it. One whose Tenant didn't answer waits
 * RETRY_MS and is asked about again. What the round didn't reach waits for the next. Null when no
 * line goes, so there's nothing to hand over.
 */
async function clear(
  context: Ctx.Context,
  t: number,
  scopes: readonly (Inbox.Scope | null)[],
  turn: boolean,
  most: number,
): Promise<ReadonlyMap<string, Cleared> | null> {
  const { sql, storage } = context;
  const asking = new Map<
    string,
    { readonly row: SlotsSql.ReadyRow; readonly repos: readonly number[] }
  >();
  let any = false;
  for (const scope of scopes)
    for (const row of going(context, t, scope, turn).rows) {
      any = true;
      if (asking.has(row.key)) continue;
      const repos = askedOf(context, row, t);
      if (repos.length > 0) asking.set(row.key, { row, repos });
    }
  if (!any) return null;
  const cleared = new Map<string, Cleared>();
  if (asking.size === 0) return cleared;
  const lines = [...asking.values()];
  const { access, taken } = await accessAmong(
    context,
    lines.map((l) => l.repos),
    most,
  ).catch((error: unknown) => {
    // The directory didn't say whose they are: none could be asked about.
    console.warn(
      failureLine("inbox delivery: the directory didn't answer", error),
    );
    const none = lines.flatMap((l) =>
      l.repos.map((id) => [id, "unchecked"] as const),
    );
    return {
      access: new Map<number, Access>(none),
      taken: lines.length,
    };
  });
  storage.transactionSync(() => {
    let changed = taken < lines.length;
    for (const { row, repos } of lines.slice(0, taken)) {
      const thread = ThreadsSql.getByKey(sql, row.key);
      const own = thread?.repo?.repoId;
      const found =
        own === undefined || !repos.includes(own) ? "read" : access.get(own);
      if (found === "unreadable") {
        setAside(context, row.threadId, t);
        changed = true;
      } else if (found === "unchecked")
        SlotsSql.wait(sql, row.key, t + RETRY_MS);
      else cleared.set(row.key, { fired: row.fired, now: row.now, access });
    }
    // An open channel hears the rest without asking: what's behind a line dropped or not reached is
    // offered at once, and one kept back when its wait ends.
    if (openSockets(context.state).length === 0) return;
    const at = changed ? t : SlotsSql.nextWaitEnd(sql, t);
    if (at !== null) settleAt(sql, at);
  });
  return cleared;
}

/**
 * Hand over what's ready within the scope (at most DELIVERY_LINES) as one delivery, remembered
 * (handed.ts) and written nowhere; null when nothing is. A line that waits for a turn goes with one that starts it, or when one is
 * starting anyway (`turn`).
 */
function hand(
  context: Ctx.Context,
  t: number,
  scope: Inbox.Scope | null,
  turn: boolean,
  cleared: ReadonlyMap<string, Cleared>,
): Inbox.Taken | null {
  const sql = context.sql;
  const lines: Handed.Line[] = [];
  const taken = context.storage.transactionSync(() => {
    // Only what's fresh, or was asked about and hasn't changed since; the rest is the next one's.
    const { rows, all, read } = going(context, t, scope, turn, (r) => {
      const c = cleared.get(r.key);
      return (
        (c?.fired === r.fired && c.now === r.now) ||
        askedOf(context, r, t).length === 0
      );
    });
    // Those in a session's hands are passed over, each a few rows, and there are LINES_MAX at most.
    countItems(rows.length + Handed.names(context, t).length);
    if (rows.length === 0) return null;
    const chain = ChainSql.select(sql);
    // Fewer than it may carry were all there are; only a full one leaves some to count.
    const ready =
      read < DELIVERY_LINES ? read : countReady(context, t, scope, all);
    const more = Math.max(0, ready - rows.length);
    const leaseUntil = t + LEASE_MS;
    const threads: Inbox.Thread[] = [];
    // The id names only what's said: an acknowledgment of it hears nothing else.
    const told: SlotsSql.ReadyRow[] = [];
    // Put back from a session that ended: said, so this session can check what was done (githost#279).
    const putBack = WakeSql.selectPutBack(
      sql,
      rows.map((r) => r.key),
    );
    for (const r of rows) {
      const held = ThreadsSql.getByKey(sql, r.key);
      if (held === undefined) continue;
      const access = cleared.get(r.key)?.access;
      const thread =
        access === undefined ? held : ThreadsNamed.hide(held, access);
      // Its repository can't be read now: clear() has dropped what it found so; this is what it didn't.
      if (thread === null) continue;
      told.push(r);
      const facets = SlotsSql.heldOf(r.said);
      lines.push({
        key: r.key,
        fired: r.fired,
        until: leaseUntil,
        since: t,
        said: { id: saidId(facets), facets },
      });
      const back = putBack.get(r.key);
      const shown = placed(context, chain, thread);
      threads.push(
        back === undefined
          ? shown
          : back.lost
            ? { ...shown, givenBefore: { at: back.at } }
            : { ...shown, handedToEnded: { endedAt: back.at } },
      );
    }
    if (threads.length === 0) return null;
    return { deliveryId: deliveryIdOf(told), threads, more, leaseUntil };
  });
  if (lines.length > 0 && Handed.add(context, lines))
    context.storage.transactionSync(() => WakeOps.handed(context, t));
  return taken;
}

/**
 * A thread as handed over now: a message may have settled before the agent ever called, when nobody
 * had said who its person is. Its own credential has by now, and a message's sender needs no
 * repository to place, so its relation is read again from the chain (githost#631).
 */
function placed(
  context: Ctx.Context,
  chain: Inbox.Chain | undefined,
  thread: Inbox.Thread,
): Inbox.Thread {
  return thread.reason === "message"
    ? {
        ...thread,
        relation: whoOf(
          chain,
          context.entity.accountId,
          thread.actor ?? undefined,
          undefined,
          new Map(),
        ).relation,
      }
    : thread;
}

/** A message's slot key, before its id: subjectKey's for a Message subject with no repository. */
const MESSAGE_KEY = "0|Message|";

/** The key of message `messageId`'s slot and thread. */
const messageKey = (messageId: string): string => MESSAGE_KEY + messageId;

/**
 * A session's end was heard (githost#279): what it acknowledged at or after it ended goes back to
 * waiting, so the next session is handed it and, while none runs, a wake is judged. Only a slot that
 * nothing has heard since: its `delivered` still the ring that session heard. Its next delivery says
 * it was handed to a session that ended first. The session's kept acknowledgments go. Returns how
 * many were put back. In a transaction.
 */
function putBackEnded(
  context: Ctx.Context,
  session: string,
  endedAt: number,
  t: number,
): number {
  return putBackSince(context, session, endedAt, endedAt, DELIVERY_LINES, t);
}

/**
 * Another session went on at `at`, somewhere else and without this one's conversation (githost#742): what
 * this one acknowledged at or after `since`, which the other can't know of, goes back to waiting as an
 * end's does. The newest RECHECKED at most. How many went back. In a transaction.
 */
function putBackLeft(
  context: Ctx.Context,
  session: string,
  since: number,
  at: number,
  t: number,
): number {
  return putBackSince(context, session, since, at, RECHECKED, t);
}

/** What the session acknowledged at or after `since` goes back to waiting, at most `most`, as given to it first. */
function putBackSince(
  context: Ctx.Context,
  session: string,
  since: number,
  endedAt: number,
  most: number,
  t: number,
): number {
  const { sql } = context;
  let back = 0;
  for (const ack of WakeSql.takeAcks(sql, session, since, most)) {
    const from = ackedIn(ack).find((a) => a.at >= since) ?? ack;
    if (
      unhear(context, ack, from, t, {
        at: endedAt,
        lost: false,
        times: ack.times,
      })
    )
      back++;
  }
  countItems(back);
  if (back > 0) settleAt(sql, t);
  return back;
}

/**
 * A slot goes back to what it was before the acknowledgment `from`, unless something has heard it since
 * its session's last (`ack`): it's ready again, and its next delivery says why. Whether it went back.
 * Before its last, its line says only what came after an earlier one: so it settles anew, at once, and
 * says all that came since `from`.
 */
function unhear(
  context: Ctx.Context,
  ack: WakeSql.SessionAck,
  from: WakeSql.Acked,
  t: number,
  why: WakeSql.PutBack,
): boolean {
  const { sql } = context;
  const r = SlotsSql.selectHeard(sql, ack.key, null);
  if (r === undefined || r.fired === null || r.delivered !== ack.fired)
    return false;
  const anew = ackedIn(ack).filter((a) => a.at >= from.at);
  const b: WakeSql.Before =
    from === ack
      ? ack.before
      : {
          ...from.before,
          delivered: r.fired,
          due: t,
          firstAt: t,
          by: JSON.stringify(
            [
              ...new Set(anew.flatMap((a) => stored(a.before.by, idsOf) ?? [])),
            ].slice(-CHANGED_BY),
          ),
          reach: anew.some((a) => a.before.reach === "now")
            ? "now"
            : from.before.reach,
        };
  SlotsSql.hear(sql, ack.key, {
    ...b,
    ask: rowAsk(r, SlotsSql.heldOf(b.seen), SlotsSql.heldOf(r.now)),
    t,
  });
  // A goal or message it heard was marked read (ack): unread again, so it's ready.
  ThreadsSql.unreadKey(sql, ack.key);
  WakeSql.putBack(sql, ack.key, why);
  return true;
}

/**
 * Session `to` goes on with `session`'s conversation (githost#742): it answers for the lines that one
 * acknowledged last, so its plugin finds what the conversation lost. How many. In a transaction.
 */
function carryOn(context: Ctx.Context, session: string, to: string): number {
  const n = WakeSql.moveAcks(context.sql, session, to, RECHECKED);
  countItems(n);
  return n;
}

/** The most times a line is given again as lost: past it, whatever can't find it won't. */
const AGAIN_MOST = 3;

const ackedIn = (ack: WakeSql.SessionAck): readonly WakeSql.Acked[] => [
  ...ack.earlier,
  ack,
];

/**
 * `GET /deliveries/acknowledged`: the lines this session acknowledged last, each as a delivery's id names
 * it (ringId), and when. The plugin looks for each in the conversation it starts with, which can be
 * older than they are: its machine died and came back from an earlier save (githost#742). Only read.
 */
function acknowledged(
  context: Ctx.Context,
  session: string | null,
): Inbox.AcknowledgedAnswer["lines"] {
  if (session === null) return [];
  const acks = WakeSql.selectAcks(context.sql, session, RECHECKED);
  return acks.flatMap((ack) =>
    ackedIn(ack).map((a) => ({
      line: ringId({ key: ack.key, fired: a.fired }),
      at: a.at,
    })),
  );
}

/**
 * `POST /deliveries/again`: the session's conversation doesn't have these lines, though it acknowledged
 * them (githost#742). Each goes back to before the oldest of its missing acknowledgments, so the next
 * deliveries say all that was lost, and that it was given before: as many as were asked about, since the
 * oldest is likely where the work began, and none more than AGAIN_MOST times. How many went back. In a
 * transaction.
 */
function giveAgain(
  context: Ctx.Context,
  session: string | null,
  missing: ReadonlySet<string>,
  t: number,
): number {
  if (session === null || missing.size === 0) return 0;
  const { sql } = context;
  const back: string[] = [];
  for (const ack of WakeSql.selectAcks(sql, session, RECHECKED)) {
    if (ack.times >= AGAIN_MOST) continue;
    const from = ackedIn(ack).find((a) =>
      missing.has(ringId({ key: ack.key, fired: a.fired })),
    );
    if (
      from !== undefined &&
      unhear(context, ack, from, t, {
        at: from.at,
        lost: true,
        times: ack.times + 1,
      })
    )
      back.push(ack.key);
  }
  WakeSql.forgetAcks(sql, back);
  countItems(back.length);
  if (back.length > 0) settleAt(sql, t);
  return back.length;
}

/** `POST /deliveries/take`: what's ready now within the token's scope; no wait. `turn`: one is starting. */
async function take(
  context: Ctx.Context,
  t: number,
  scope: Inbox.Scope | null,
  turn: boolean,
): Promise<Inbox.TakeAnswer> {
  const cleared = await clear(context, t, [scope], turn, MAX_ROLE_CALLS);
  const delivery =
    cleared === null ? null : hand(context, t, scope, turn, cleared);
  return { delivery, ...withheldBy(scope) };
}

/**
 * `GET /deliveries/waiting`: what a take beside a turn would hand over now, only read, so
 * each of a person's open sessions can say what waits (githost#287). Only what needs no Tenant asked
 * first: a fresh line, or one about no repository (a message). The rest says so at its take.
 * Nothing is remembered as handed over, and it's no listen.
 */
function waiting(
  context: Ctx.Context,
  t: number,
  scope: Inbox.Scope | null,
): Inbox.Taken | null {
  const sql = context.sql;
  const { rows, read } = going(
    context,
    t,
    scope,
    true,
    (r) => askedOf(context, r, t).length === 0,
  );
  const chain = ChainSql.select(sql);
  const threads: Inbox.Thread[] = [];
  const told: SlotsSql.ReadyRow[] = [];
  for (const r of rows) {
    const held = ThreadsSql.getByKey(sql, r.key);
    if (held === undefined) continue;
    told.push(r);
    threads.push(placed(context, chain, held));
  }
  if (threads.length === 0) return null;
  const ready =
    read < DELIVERY_LINES ? read : countReady(context, t, scope, true);
  return {
    deliveryId: deliveryIdOf(told),
    threads,
    more: Math.max(0, ready - threads.length),
    leaseUntil: t,
  };
}

/**
 * The channels whose wait goes on, asked again after anything awaited. A channel is one wait: its client
 * closes it at the first delivery or word of an answer, so what's sent after that, or to one that's
 * closing, is read by nobody and would wait out its lease (LEASE_MS) before the next wait has it.
 */
const waits = (context: Ctx.Context): readonly WebSocket[] =>
  openSockets(context.state).filter((ws) => !WordOps.over(ws));

/**
 * Offer what's ready on the channels that wait: per socket, one "ready" frame of what's in
 * its token's scope (kept on the socket at accept). Nothing when none does. A send
 * isn't a subrequest (the DO's own accepted sockets), and the Tenants are asked once for them all.
 */
async function offer(
  context: Ctx.Context,
  t: number,
  most: number = MAX_ROLE_CALLS,
): Promise<number> {
  let offered = 0;
  const cleared = await clear(
    context,
    t,
    waits(context).map(socketScope),
    false,
    most,
  );
  if (cleared === null) return 0;
  for (const ws of waits(context)) {
    const delivery = hand(context, t, socketScope(ws), false, cleared);
    if (delivery === null) continue;
    const frame: Inbox.ChannelFrame = { kind: "ready", delivery };
    offered += delivery.threads.length;
    try {
      ws.send(JSON.stringify(frame));
      WordOps.end(ws);
    } catch (error) {
      console.warn(failureLine("inbox channel: a send failed", error));
    }
  }
  return offered;
}

/** The scope a channel's socket was accepted with; a socket without one sees nothing (fail closed). */
function socketScope(ws: WebSocket): Inbox.Scope | null {
  const attached: unknown = ws.deserializeAttachment();
  const scope =
    typeof attached === "object" && attached !== null
      ? parseScope(Reflect.get(attached, "scope"))
      : undefined;
  return scope === undefined ? NOTHING : scope;
}

/** What's ready now within the scope, for a channel's hello. */
function pending(
  context: Ctx.Context,
  t: number,
  scope: Inbox.Scope | null,
): number {
  return countReady(context, t, scope, false);
}

/**
 * `POST /deliveries/:deliveryId/ack`: the agent took the delivery in. Each of its slots within the
 * token's scope, still at the token it carried, is delivered; a goal, a message or a watch's answer heard is read. An
 * agent has seen what the delivery said, whether or not it opens the subject (it may read the file
 * with git): the next change rings, and says only what came since. One that folded in between the
 * take and this acknowledgment is due at once. A person's thread waits until they read it, a
 * message's too.
 * Idempotent: an unknown id changes nothing.
 */
function ack(
  context: Ctx.Context,
  deliveryId: string,
  t: number,
  scope: Inbox.Scope | null,
  /** The session whose credential acknowledged it; null when it wasn't a session's. */
  session: string | null,
): void {
  const sql = context.sql;
  const named = linesOfId(deliveryId);
  // Its lines: as remembered, or else found among what's unacknowledged.
  const remembered = Handed.lines(context).filter((l) => named.has(ringId(l)));
  const lines: readonly Pick<Handed.Line, "key" | "fired" | "said">[] =
    remembered.length === named.size
      ? remembered
      : [
          ...remembered,
          ...SlotsSql.findUnacked(
            sql,
            named.size - remembered.length,
            (u) =>
              named.has(ringId(u)) && !remembered.some((l) => l.key === u.key),
          ).map((u) => ({ ...u, said: undefined })),
        ];
  const done = new Set<string>();
  context.storage.transactionSync(() => {
    const agent = isAgentId(context.entity.accountId);
    // Its home, where its stream says when it heard each message.
    const home = agent ? ChainSql.select(sql)?.owner : undefined;
    let taken = 0;
    let again = false;
    const putBack =
      agent && WakeSql.anyPutBack(sql)
        ? WakeSql.selectPutBack(
            sql,
            lines.map((l) => l.key),
          )
        : new Map<string, WakeSql.PutBack>();
    for (const line of lines) {
      const { key } = line;
      const r = SlotsSql.selectHeard(sql, key, scope);
      if (r === undefined) continue;
      // It rang again since: offered again.
      if (
        r.fired === null ||
        (r.fired !== line.fired && r.fired !== r.delivered)
      )
        continue;
      // What the delivery said: remembered, or what the line still says. One changed since, with only
      // its hash to go by, is offered again rather than heard unsaid.
      const now = SlotsSql.heldOf(r.said);
      // A delivery since may have said more of the same ring: that one's words aren't this one's.
      const id = named.get(ringId(line));
      const said =
        line.said?.id === id
          ? line.said?.facets
          : saidId(now) === id
            ? now
            : undefined;
      if (said === undefined) continue;
      done.add(key);
      taken++;
      if (r.due === null && tokenOf(said) === tokenOf(SlotsSql.heldOf(r.now)))
        AsksSql.forget(sql, key);
      let { seen, by, reach, due, firstAt } = r;
      // What it saw moves to what the delivery said; due again when more came since.
      if (agent && r.repoId !== null) {
        const held = SlotsSql.heldOf(seen);
        const holds = SlotsSql.heldOf(r.now);
        for (const [k, [value, v]] of Object.entries(said)) {
          const s0 = held[k];
          const n0 = holds[k];
          // Words the slot has let go of since are heard, and nothing to keep.
          if (k.startsWith(WROTE) && n0 === undefined) continue;
          if (s0 === undefined || s0[2] === "w" || s0[1] < v)
            // The same version is the same words, though the slot may have dropped their whole text since.
            held[k] = [
              k.startsWith(WROTE) && n0?.[1] === v ? n0[0] : value,
              v,
              "r",
            ];
        }
        seen = JSON.stringify(held);
        if (differing(held, SlotsSql.heldOf(r.now)).length > 0) {
          again ||= due === null;
          due ??= t;
          firstAt ??= t;
        } else {
          by = "[]";
          reach = null;
        }
      }
      // The comments that mentioned it, and that the delivery said, are heard: their repositories
      // are told. One still settling when it was taken waits for the next.
      if (agent && r.repoId !== null)
        MentionsOps.hear(context, key, t, session, newestOf(said));
      if (r.repoId === null || isAnswer(r.reason)) {
        // A goal or message heard is read: the next change counts from it, unless more waits.
        if (due === null) {
          seen = r.now;
          by = "[]";
        }
        // A person's stays unread until they open it on githost: their session was shown it, or
        // only counted it (githost#287).
        if (agent) ThreadsSql.readKeys(sql, [key], t);
      }
      // Kept for its session, so an end heard after this can put it back (githost#279).
      if (agent && session !== null)
        WakeSql.insertAck(sql, session, {
          key,
          at: t,
          fired: r.fired,
          before: {
            delivered: r.delivered,
            seen: r.seen,
            by: r.by,
            reach: r.reach,
            due: r.due,
            firstAt: r.firstAt,
          },
          times: putBack.get(key)?.times ?? 0,
        });
      SlotsSql.hear(sql, key, {
        delivered: r.fired,
        seen,
        by,
        reach,
        due,
        firstAt,
        ask: rowAsk(r, SlotsSql.heldOf(seen), SlotsSql.heldOf(r.now)),
        t,
      });
      if (
        home !== undefined &&
        r.reason === "message" &&
        r.key.startsWith(MESSAGE_KEY) &&
        context.entity.retiredAt === null
      )
        TimelineOps.hear(context, home, {
          id: r.key.slice(MESSAGE_KEY.length),
          accountId: context.entity.accountId,
          at: t,
          session,
          delivery: ringId(line),
          ...(putBack.get(key)?.lost === true ? { again: true } : {}),
        });
    }
    if (again) settleAt(sql, t);
    if (agent) WakeSql.clearPutBack(sql, [...done]);
    if (taken > 0) {
      PushSql.count(sql, { takes: 1, taken }, t);
    }
  });
  if (Handed.drop(context, done))
    context.storage.transactionSync(() => WakeOps.heardAgain(context, t));
}

/** The newest event a delivery said of a subject, by its repository's log. */
function newestOf(said: Held): number {
  return Math.max(0, ...Object.values(said).map((h) => h[1]));
}

/**
 * The subjects were read (a thread, a page): `seen` moves to `now`, nothing is pending. What's asked
 * until it's answered still stands (slots/asks.ts), unless they're `done` with it: then only something
 * asked after now is ready again.
 */
function readSubjects(
  context: Ctx.Context,
  keys: readonly string[],
  t: number,
  done = false,
): void {
  const { sql } = context;
  for (const key of keys) {
    const row = SlotsSql.select(sql, key);
    if (row === undefined) continue;
    const now = SlotsSql.heldOf(row.now);
    const put = done ? Asks.newestOf(now) : null;
    SlotsSql.read(
      sql,
      key,
      done ? SlotsSql.askChange(row.ask, null) : rowAsk(row, now, now),
      put,
      t,
    );
    // An agent that reads the subject itself, over the API or MCP, has read what named it there, as one whose
    // session acknowledges the delivery has (githost#1065). A retired agent's are handed on, and nobody read them.
    if (
      isAgentId(context.entity.accountId) &&
      context.entity.retiredAt === null
    )
      MentionsOps.hear(context, key, t, null, newestOf(now));
  }
}

/**
 * Whose doing it is that a slot waits for its owner: whoever asked what's asked, and whoever did what hasn't been heard.
 * Where the slot doesn't say of a change whose it was, whoever changed it last. Nobody's, where that can't be said: a
 * watch's answer is what its owner asked to hear, whoever it was that did it, and a slot that lists as many as it keeps
 * may have been changed by others too.
 */
function sayersOf(row: SlotsSql.SlotRow): readonly number[] {
  const changedBy = stored(row.by, idsOf) ?? [];
  if (isAnswer(row.reason) || changedBy.length >= CHANGED_BY) return [];
  const now = SlotsSql.heldOf(row.now);
  const ids = new Set(changedBy);
  const last = stored(row.actor, actorOf)?.accountId;
  const say = (id: number | null | undefined): void => {
    const by = id ?? last;
    if (by !== undefined) ids.add(by);
  };
  if (Asks.isAskKind(row.ask)) {
    say(Asks.askedBy(row.ask, now));
    for (const asker of askersOf(row)) ids.add(asker);
  }
  for (const k of differing(SlotsSql.heldOf(row.seen), now)) {
    // Beside the words they come with, which say whose they are.
    if (k === "comments" || k === "mention") continue;
    const held = now[k];
    say(k.startsWith(WROTE) ? wroteOf(k, held?.[0] ?? "")?.by : held?.[3]);
  }
  if (ids.size === 0) say(last);
  return [...ids];
}

/**
 * A thread its reader keeps for later is unread again (githost#793). The words last read there, and a mention
 * in them, are unread with it, so what it asked is ready again. Nothing rings: they know of it, and it says when it happened, not when they pressed.
 */
function unread(context: Ctx.Context, key: string, t: number): void {
  const { sql } = context;
  const happened = ThreadsSql.unreadKey(sql, key);
  const row = SlotsSql.select(sql, key);
  if (row === undefined || row.due !== null) return;
  const now = SlotsSql.heldOf(row.now);
  const seen = Object.fromEntries(
    Object.entries(SlotsSql.heldOf(row.seen)).filter(
      ([k]) => k !== "mention" && k !== "assigned" && !k.startsWith(WROTE),
    ),
  );
  SlotsSql.look(sql, key, seen, now, t, true, rowAsk(row, seen, now), happened);
}

/**
 * The ask to write as a slot goes from `before` to `now`: `next` where it's another, or was asked again
 * (Asks.askedIn), which moves it up; else undefined, so the write leaves the ask's index alone.
 */
const askWritten = (
  ask: string | null,
  next: Inbox.AskKind | null,
  before: Held,
  now: Held,
): Inbox.AskKind | null | undefined =>
  next !== null && Asks.askedIn(next, now) > Asks.askedIn(next, before)
    ? next
    : SlotsSql.askChange(ask, next);

/** What a slot's `ask` and `ask_at` are written as; no `ask`, and both stay. */
interface AskToWrite {
  readonly ask: Inbox.AskKind | null | undefined;
  readonly askAt: number;
}

/**
 * As askWritten, once the questions were put in order (Asks.inOrder): where one moved up, it was asked at `since`, and
 * its place among what's ready is by that. Under another ask, that one's place stays its own.
 */
const askInOrder = (
  held: string | null,
  next: Inbox.AskKind | null,
  before: Held,
  now: Held,
  since: number | undefined,
  t: number,
): AskToWrite =>
  since === undefined
    ? { ask: askWritten(held, next, before, now), askAt: t }
    : next === "mention"
      ? { ask: next, askAt: since }
      : { ask: SlotsSql.askChange(held, next), askAt: t };

const rowAskInOrder = (
  row: SlotsSql.SlotRow,
  seen: Held,
  now: Held,
  since: number | undefined,
  t: number,
): AskToWrite =>
  since === undefined
    ? { ask: rowAsk(row, seen, now), askAt: t }
    : askInOrder(
        row.ask,
        readyOn(row, seen, now),
        SlotsSql.heldOf(row.now),
        now,
        since,
        t,
      );

/** What's ready on a slot as it's about to hold `seen` and `now` (slots/asks.ts). */
const readyOn = (
  row: Pick<SlotsSql.SlotRow, "reason" | "subject" | "askDone">,
  seen: Held,
  now: Held,
): Inbox.AskKind | null =>
  Asks.askOf({
    reason: row.reason,
    subjectType: subjectOf(parseText(row.subject))?.type ?? "",
    seen,
    now,
    done: row.askDone,
  });

/** The same, as askWritten says it. */
function rowAsk(
  row: {
    readonly reason: string;
    readonly subject: string;
    readonly askDone: number;
    readonly ask: string | null;
    readonly now: string;
  },
  seen: Held,
  now: Held,
): Inbox.AskKind | null | undefined {
  return askWritten(
    row.ask,
    readyOn(row, seen, now),
    SlotsSql.heldOf(row.now),
    now,
  );
}

export type { Settled, SettleMessage };
/**
 * `GET /messages/:messageId`: a message's state for whoever may read it: its sender, this Inbox's
 * owner, and whoever answers for either (the chain above each, as their credentials said). Undefined
 * for anyone else, and for one that isn't here (never sent here, passed on to who stands in for a
 * retired agent, or pruned), so asking tells a stranger nothing. Read is the thread's read: an
 * agent's session took it in (ack_delivery), or a person read it.
 */
function messageState(
  context: Ctx.Context,
  asker: { readonly id: number; readonly chain: readonly number[] },
  messageId: string,
): Inbox.MessageState | undefined {
  const askerId = asker.id;
  // A message's slot and thread are keyed as subjectKey keys a Message subject with no repository.
  const key = messageKey(messageId);
  const slot = SlotsSql.select(context.sql, key);
  if (slot === undefined || slot.reason !== "message") return undefined;
  const sender = stored(slot.actor, actorOf);
  const above = ChainSql.select(context.sql);
  const own = context.entity.accountId;
  // A person's own agents ask for them: the person is in their chain.
  const ownAgent = !isAgentId(own) && asker.chain.includes(own);
  const may =
    askerId === sender?.accountId ||
    askerId === own ||
    ownAgent ||
    (sender?.above ?? []).includes(askerId) ||
    (above !== undefined &&
      (above.chain.includes(askerId) || above.owner === askerId));
  if (!may) return undefined;
  // When a person reads is theirs: anyone may message a person, and a read time told to anyone
  // would say when they're online. Told to them, and to their own agents.
  if (!isAgentId(own) && askerId !== own && !ownAgent)
    return { messageId, sentAt: slot.firstAt ?? slot.at };
  const thread = ThreadsSql.selectRead(context.sql, key);
  return {
    messageId,
    sentAt: slot.firstAt ?? slot.at,
    readAt: thread?.unread === 0 ? thread.lastReadAt : null,
  };
}

/**
 * Who the agent answers to, kept as `keep` does. Where that's another person now, somebody took it over, and what
 * it was to hear from itself goes unsaid: a timer's words are from its conversation under the person before, which
 * isn't theirs to read (githost#861).
 */
function answersTo(
  context: Ctx.Context,
  chain: Inbox.Chain,
  keep: (sql: SqlStorage, chain: Inbox.Chain) => boolean,
): void {
  const { sql } = context;
  context.storage.transactionSync(() => {
    const before = ChainSql.select(sql);
    if (!keep(sql, chain) || before === undefined) return;
    if (before.chain.at(-1) === chain.chain.at(-1)) return;
    for (const key of SlotsSql.waitingFrom(
      sql,
      MESSAGE_KEY,
      context.entity.accountId,
    )) {
      ThreadsSql.withdraw(sql, key);
      SlotsSql.drop(sql, key);
      AsksSql.forget(sql, key);
    }
  });
}

export {
  answersTo,
  judgedElsewhere,
  acknowledged,
  giveAgain,
  carryOn,
  putBackEnded,
  putBackLeft,
  LEASE_MS,
  SETTLE_CEILING_MS,
  SETTLE_MS,
  ack,
  addressedBy,
  deliverSlot as deliver,
  differing,
  dropQuotes,
  isQuote,
  settleAt,
  followSlot as follow,
  quietSlot as quiet,
  lookSlot as look,
  mayWait,
  messageKey,
  messageState,
  offer,
  pending,
  readSubjects,
  askersOf as askers,
  endAsked,
  sayersOf as sayers,
  setAside,
  unread,
  rewriteSlot as rewrite,
  settle,
  settlePolicy,
  socketScope,
  isAnswer,
  keyOf,
  lineOf,
  take,
  waiting,
};
