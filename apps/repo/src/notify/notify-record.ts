// The notify recorder: run by collab's one Record.event in
// the transaction that appended the event. It reads the item, its assignees and its requested
// reviewers from DO SQL, computes the recipients, and puts one notification per recipient on the
// outbox, with the actor's own look beside them. It makes no call. Its writes are bounded by the
// item's caps: the author, MAX_ASSIGNEES assignees, one named account and the mentions one text
// resolved (MAX_LOOKUP at most). The teams it mentions and the item's earlier commenters have no
// cap: their first page is told here, and the rest a page a message (notify-actor.ts).
import { isAgentId, MODS_ID } from "@githost/directory/read";
import { REASONS, REASON_NAMES } from "@githost/github-shapes/notifications";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as ActorRef from "../inbox/actor-ref.ts";
import type * as Events from "../events/events.ts";
import * as InboxJson from "../inbox/inbox-json.ts";
import type * as Inbox from "../inbox/inbox.ts";
import * as CiReviewsSql from "../ci/ci-reviews-sql.ts";
import * as CiRunsSql from "../ci/ci-runs-sql.ts";
import * as EventsSql from "../events/events-sql.ts";
import * as Words from "../events/words.ts";
import * as IssuesReach from "../issues/issues-reach.ts";
import * as IssuesRefs from "../issues/issues-refs.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import { MAX_MENTION_TEAMS } from "../tenant/reach/reach.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Pulls from "../pulls/pulls.ts";
import * as ReleasesSql from "../releases/releases-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as SubscriptionsSql from "../subscriptions/subscriptions-sql.ts";
import * as Notify from "./notify.ts";
import * as NotifyRecipients from "./notify-recipients.ts";
import * as NotifyState from "./notify-state.ts";

/** The item an event is about: an issue's or pull request's number, from its subject or payload. */
function itemNumber(event: Events.Val): number | null {
  const s = event.subject;
  if (s.kind === "issue" || s.kind === "pull") return Number(s.id);
  const p = event.payload;
  const n =
    s.kind === "issue-comment"
      ? p.issue
      : s.kind === "review" || s.kind === "review-comment"
        ? p.pull
        : undefined;
  return typeof n === "number" ? n : null;
}

/** The account an event names (assigned or asked to review, or no longer), if it's one. */
function namedOf(event: Events.Val): number | null {
  const p = event.payload;
  const n = event.type.endsWith("assigned") ? p.assignee : p.reviewer;
  return typeof n === "number" ? n : null;
}

/**
 * The teams an event tells by id, each a page of its members at a time: an environment's reviewers, a team asked to
 * review a pull request or no longer, and those whose request a review answered (githost#400).
 */
function teamsByIdOf(event: Events.Val): readonly number[] {
  const { team, teams, answered } = event.payload;
  const listed = event.subject.kind === "run" ? teams : answered;
  if (InboxJson.isIdList(listed)) return listed;
  return typeof team === "number" ? [team] : [];
}

/** Whom an event's text mentions; for an edit, only whom it newly names (its payload's `named`). */
function mentionsOf(event: Events.Val): readonly number[] {
  if (event.type !== "issues.edited" && event.type !== "pulls.edited")
    return event.mentions ?? [];
  const named = event.payload.named;
  if (!Array.isArray(named)) return [];
  const items: readonly unknown[] = named;
  return items.filter((id) => typeof id === "number");
}

/** The reasons an event's `tell` may name: github-shapes' reasons table marks them. */
const TOLD_REASONS: readonly Inbox.Reason[] = REASON_NAMES.filter(
  (r) => REASONS[r].told,
);

/** The agents whose question an event answers (its payload's `answers`). */
function answersOf(event: Events.Val): readonly number[] {
  const { answers } = event.payload;
  return InboxJson.isIdList(answers) ? answers : [];
}

/** Those of them it leaves without an answer (its payload's `unanswered`). */
function unansweredOf(event: Events.Val): readonly number[] {
  const { unanswered } = event.payload;
  return InboxJson.isIdList(unanswered) ? unanswered : [];
}

/** The most accounts one event's `tell` reaches; the rest are dropped. */
const TELL_MAX = 20;

/** Whom an event tells by name, and how a comment that mentions them asked to be heard. */
interface Told {
  readonly accountId: number;
  readonly reason: Inbox.Reason;
  readonly reach: Inbox.ReachChoice | null;
  /** The actor, told of its own act (ci-jobs-ops.ts finishedTell). */
  readonly mine?: boolean;
}

const reachOf = (v: unknown): Inbox.ReachChoice | null =>
  v === "now" || v === "send" ? v : null;

/**
 * How `accountId` was asked to hear an event's text: its payload's judged choices (issues-reach.ts),
 * which name only those it mentions, or say how everyone else hears it too (a mod's comment).
 */
function choiceFor(
  event: Events.Val,
  accountId: number,
): Inbox.ReachChoice | null {
  const reach = event.payload.reach;
  if (typeof reach !== "object" || reach === null) return null;
  return (
    reachOf(Reflect.get(reach, String(accountId))) ??
    reachOf(Reflect.get(reach, IssuesReach.EVERYONE))
  );
}

/** Whom an event tells by name: its payload's `tell`, `[{accountId, reason}]`, as far as it reads. */
function toldOf(event: Events.Val): Told[] {
  const tell = event.payload.tell;
  if (!Array.isArray(tell)) return [];
  // Bounded so a payload can't fan out without limit: an event names a handful of accounts.
  const items: readonly unknown[] = tell.slice(0, TELL_MAX);
  const out: Told[] = [];
  for (const t of items) {
    if (typeof t !== "object" || t === null) continue;
    const accountId: unknown = Reflect.get(t, "accountId");
    const given: unknown = Reflect.get(t, "reason");
    const reason = TOLD_REASONS.find((r) => r === given);
    if (typeof accountId === "number" && reason !== undefined)
      out.push({
        accountId,
        reason,
        reach: reachOf(Reflect.get(t, "reach")),
        ...(Reflect.get(t, "mine") === true ? { mine: true } : {}),
      });
  }
  return out;
}

interface TeamPageMessage {
  readonly type: "notify/team-page";
  /** The event that mentions the teams, by its seq in the log; 0 for a `turn`, which is of none. */
  readonly seq: number;
  /** The organization whose teams they are: the repository's owner when it was written. */
  readonly orgId: number;
  readonly slugs: readonly string[];
  /** Everyone up to this account has been told. */
  readonly after: number;
  /** Failures in a row at this page. */
  readonly tries: number;
  /** In place of `slugs`: teams by id (teamsByIdOf). */
  readonly ids?: readonly number[] | undefined;
  /** The teams a text mentioned before an edit or a delete: their members hold what it says now. */
  readonly words?: true | undefined;
  /** In place of an event's news: whose move this pull request is, as it stands when the page is read (recordTurn). */
  readonly turn?: number | undefined;
}

/** A page each for `ids`' teams, as many at a time as the Tenant expands at once. */
function enqueueTeams(
  context: Pick<Repo.Context, "sql" | "entity">,
  ids: readonly number[],
  about: Pick<TeamPageMessage, "seq" | "turn">,
): void {
  for (let i = 0; i < ids.length; i += MAX_MENTION_TEAMS)
    enqueueTeamPage(context.sql, {
      ...about,
      orgId: context.entity.ownerId,
      slugs: [],
      ids: ids.slice(i, i + MAX_MENTION_TEAMS),
      after: 0,
      tries: 0,
    });
}

function enqueueTeamPage(
  sql: Repo.Context["sql"],
  message: Omit<TeamPageMessage, "type">,
  scheduled?: number,
  failing?: true,
): void {
  const queued: TeamPageMessage = { type: "notify/team-page", ...message };
  QueueSql.enqueue(sql, queued, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled,
    failing,
  });
}

/**
 * notify/participant-page: the next page of an item's earlier commenters to tell of event `seq`,
 * after the account `after`.
 */
interface ParticipantPageMessage {
  readonly type: "notify/participant-page";
  readonly seq: number;
  readonly after: number;
  /** Who may hold words the event edited or deleted, rather than who hears of it. */
  readonly words?: true | undefined;
}

function enqueueParticipantPage(
  sql: Repo.Context["sql"],
  message: Omit<ParticipantPageMessage, "type">,
): void {
  const queued: ParticipantPageMessage = {
    type: "notify/participant-page",
    ...message,
  };
  QueueSql.enqueue(sql, queued, { priority: Queue.PRIORITY_BACKGROUND });
}

/**
 * notify/watcher-page: the next page of those who watch the repository to tell of event `seq`, after
 * the account `after`.
 */
interface WatcherPageMessage {
  readonly type: "notify/watcher-page";
  readonly seq: number;
  readonly after: number;
  /** Who may hold words the event edited or deleted, those who stopped watching since among them. */
  readonly words?: true | undefined;
}

function enqueueWatcherPage(
  sql: Repo.Context["sql"],
  message: Omit<WatcherPageMessage, "type">,
): void {
  const queued: WatcherPageMessage = {
    type: "notify/watcher-page",
    ...message,
  };
  QueueSql.enqueue(sql, queued, { priority: Queue.PRIORITY_BACKGROUND });
}

/**
 * notify/named-page: a text that named issues here (`numbers`) was edited or deleted, and whoever holds
 * a line its naming made is told the words as they stand, a page of the first issue's subscribers a
 * turn. A text here is read here; one from another repository comes with its words (`said`).
 */
interface NamedPageMessage {
  readonly type: "notify/named-page";
  readonly numbers: readonly number[];
  readonly sourceRepoId: number;
  readonly sourceNumber: number;
  /** The text: a comment, or null for the source's body. */
  readonly commentId: number | null;
  /**
   * From another repository, public when it sent them: its title and the sentence naming the issue
   * as they stand there ("" when none does). Absent for a source here.
   */
  readonly said?: { readonly title: string; readonly sentence: string };
  /** Past this account in the first issue's subscribers. */
  readonly after: number;
}

function enqueueNamedPage(
  sql: Repo.Context["sql"],
  message: Omit<NamedPageMessage, "type">,
): void {
  if (message.numbers.length === 0) return;
  const queued: NamedPageMessage = { type: "notify/named-page", ...message };
  QueueSql.enqueue(sql, queued, { priority: Queue.PRIORITY_BACKGROUND });
}

/**
 * One page of notify/named-page: the first issue's subscribers, ever, who may hold the line the text's
 * naming made, each told its words as they stand under the text's own facet (NotifyState.referencedKey),
 * "" when it names the issue no more. An issue the text never first named (another text of the source
 * did, or it was never recorded) is passed over. Then the next page, or the next issue.
 */
function recordNamedPage(
  context: Pick<Repo.Context, "sql" | "entity">,
  message: NamedPageMessage,
  outbox: Notify.Outbox,
  at: number,
): void {
  const { sql, entity } = context;
  const [number, ...rest] = message.numbers;
  if (number === undefined) return;
  const next = (): void => {
    enqueueNamedPage(sql, { ...message, numbers: rest, after: 0 });
  };
  const here = message.sourceRepoId === entity.repoId;
  const row = IssuesSql.selectRow(sql, number);
  const named =
    row === undefined
      ? undefined
      : IssuesSql.selectCrossReferenceText(
          sql,
          number,
          message.sourceRepoId,
          message.sourceNumber,
        );
  if (
    row === undefined ||
    named === undefined ||
    (here && named !== message.commentId) ||
    (!here && message.said === undefined)
  ) {
    next();
    return;
  }
  const page = IssuesSql.selectEverSubscribed(
    sql,
    number,
    message.after,
    Notify.PARTICIPANT_PAGE,
  );
  const last = page.at(-1);
  if (page.length === Notify.PARTICIPANT_PAGE && last !== undefined)
    enqueueNamedPage(sql, { ...message, after: last });
  else next();
  if (page.length === 0) return;
  const key = NotifyState.referencedKey(
    message.sourceRepoId,
    message.sourceNumber,
    message.commentId,
  );
  // Its version: this log's newest, so it replaces what the reference's own event told.
  const v = EventsSql.lastSeq(sql);
  const delivery: Inbox.Delivery = {
    ...subjectBase(
      entity,
      row,
      "r" + String(entity.repoId) + ".n" + String(v) + "." + key,
      null,
      at,
    ),
    reason: null,
    involved: null,
    rewrite: true,
    state: {
      v,
      now: { [key]: namedNow(sql, message, number) },
      was: { [key]: "" },
    },
  };
  for (const id of page)
    outbox.put(Notify.inboxDest(id), { type: "inbox/delivery", at, delivery });
}

/**
 * Whose move pull request `number` is, for `accounts` asked to review it: the review is ready for them
 * while it isn't its author's (inbox slots/asks.ts). Quiet: the pull request's own events say what
 * happened, and this only moves what's ready. Its version is this log's newest, the event that moved it
 * or one before. A team's members are told a page at a time (`turn`), and as they're asked.
 */
function recordTurn(
  context: Pick<Repo.Context, "sql" | "entity">,
  number: number,
  accounts: readonly number[],
  onAuthor: boolean,
  outbox: Notify.Outbox,
  at: number,
): void {
  const row = IssuesSql.selectRow(context.sql, number);
  if (row === undefined) return;
  const delivery = quietly(
    context,
    row,
    ".t",
    NotifyState.flag("turn", onAuthor, !onAuthor),
    at,
  );
  for (const id of accounts)
    outbox.put(Notify.inboxDest(id), { type: "inbox/delivery", at, delivery });
}

/**
 * What the author of pull request `number` has to do next, for the author: it's ready for them while
 * they do (inbox slots/asks.ts, githost#388). Quiet, as recordTurn is: the review told them.
 */
function recordYours(
  context: Pick<Repo.Context, "sql" | "entity">,
  number: number,
  move: Pulls.AuthorsMove | null,
  /** Whose review made it theirs. */
  by: number | null,
  outbox: Notify.Outbox,
  at: number,
): void {
  const row = IssuesSql.selectRow(context.sql, number);
  if (row === undefined) return;
  outbox.put(Notify.inboxDest(row.authorId), {
    type: "inbox/delivery",
    at,
    delivery: {
      ...quietly(
        context,
        row,
        ".y",
        { now: { yours: move ?? "" }, was: {} },
        at,
      ),
      actor: by === null ? null : ActorRef.actorRef(by, null),
    },
  });
}

/**
 * A change an agent handed over conflicts with `base`, for the agent that opened it: ready for it, so it's woken, since
 * nobody else will mend it (githost#1197). `base` null: it's over, which is no news, and takes back a line it hasn't read.
 */
function recordConflict(
  context: Pick<Repo.Context, "sql" | "entity">,
  number: number,
  base: string | null,
  outbox: Notify.Outbox,
  at: number,
): void {
  const row = IssuesSql.selectRow(context.sql, number);
  if (row === undefined) return;
  const state: NotifyState.Change = {
    now: { conflict: base ?? "" },
    was: { conflict: "" },
  };
  const delivery = quietly(context, row, ".c", state, at);
  outbox.put(Notify.inboxDest(row.authorId), {
    type: "inbox/delivery",
    at,
    delivery:
      base === null
        ? delivery
        : { ...delivery, reason: "merge_conflict", quiet: false },
  });
}

/** A facet of an issue or pull request that's so and is no news, its version this log's newest. */
function quietly(
  context: Pick<Repo.Context, "sql" | "entity">,
  row: IssuesSql.IssueRow,
  tag: string,
  change: NotifyState.Change,
  at: number,
): Inbox.Delivery {
  const { sql, entity } = context;
  const v = EventsSql.lastSeq(sql);
  return {
    ...subjectBase(
      entity,
      row,
      "r" + String(entity.repoId) + tag + String(v) + "." + String(row.number),
      null,
      at,
    ),
    reason: null,
    involved: null,
    quiet: true,
    state: { v, now: change.now, was: change.was },
  };
}

/** The reference's facet as its text stands: what notify-state.ts wrote at first, or "" when it names `number` no more. */
function namedNow(
  sql: Repo.Context["sql"],
  message: NamedPageMessage,
  number: number,
): string {
  if (message.said !== undefined)
    return message.said.sentence === ""
      ? ""
      : JSON.stringify({
          from: "public",
          number: message.sourceNumber,
          title: message.said.title,
          words: message.said.sentence,
          repoId: message.sourceRepoId,
        } satisfies Inbox.Referenced);
  const source = IssuesSql.selectRow(sql, message.sourceNumber);
  const comment =
    message.commentId === null
      ? undefined
      : IssuesSql.selectCommentRow(sql, message.commentId);
  const text =
    message.commentId === null
      ? source?.body
      : comment === undefined || comment.deletedAt !== null
        ? undefined
        : comment.body;
  const words =
    text === undefined ? undefined : IssuesRefs.sentenceNaming(text, number);
  return source === undefined || words === undefined || words === ""
    ? ""
    : JSON.stringify({
        from: "here",
        number: message.sourceNumber,
        title: source.title,
        words,
      } satisfies Inbox.Referenced);
}

/** A later page of `event`'s participants: tells those of them nothing else told. */
function recordParticipantPage(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
  after: number,
  words: boolean,
): void {
  if (words) {
    rewrite(context, event, outbox, after);
    return;
  }
  deliver(context, event, outbox, { kind: "participants", after });
}

/**
 * Notify each recipient of `event` through `outbox`; nothing for a type that notifies no one. The
 * teams it mentions and its earlier commenters past their first page go on from the queue, armed
 * in the same transaction.
 */
function record(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
): void {
  hear(context, event, outbox);
  if (
    NotifyRecipients.heardByWatchers(event.type) &&
    SubscriptionsSql.any(context.sql, false)
  )
    enqueueWatcherPage(context.sql, { seq: event.seq, after: 0 });
  // Last, so whoever hears of a delete and holds its words is told in that order.
  if (Words.wrote(event) === "changed") {
    rewrite(context, event, outbox, null);
    if (SubscriptionsSql.any(context.sql, true))
      enqueueWatcherPage(context.sql, {
        seq: event.seq,
        after: 0,
        words: true,
      });
  }
}

/**
 * A page of the repository's watchers, told of `event`: those nothing else tells, and nobody who
 * unsubscribed from its item. Or, for `words`, what a comment they may hold says now. Whether each
 * still reads the repository is their Inbox's to ask as it settles, as for anyone told.
 */
function recordWatcherPage(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
  message: WatcherPageMessage,
): void {
  const { sql } = context;
  const words = message.words === true;
  const page = words
    ? SubscriptionsSql.everPage(sql, message.after, Notify.WATCHER_PAGE)
    : SubscriptionsSql.page(sql, message.after, Notify.WATCHER_PAGE).map(
        (s) => s.accountId,
      );
  const last = page.at(-1);
  if (page.length === Notify.WATCHER_PAGE && last !== undefined)
    enqueueWatcherPage(sql, {
      seq: event.seq,
      after: last,
      ...(words ? { words } : {}),
    });
  if (page.length === 0) return;
  if (words) rewriteWatchers(context, event, outbox, page);
  else if (event.subject.kind === "release")
    releaseToWatchers(context, event, outbox, page);
  else deliver(context, event, outbox, { kind: "watchers", members: page });
}

/**
 * A release published, to a page of watchers: each one's only reason to hear of it. Nothing once it's
 * deleted or a draft again. Its path is its tag's, which both GitHub's API and its page here answer.
 */
function releaseToWatchers(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
  members: readonly number[],
): void {
  const { sql, entity } = context;
  const release = ReleasesSql.selectRow(sql, Number(event.subject.id));
  if (release === undefined || release.draft !== 0) return;
  const id = "r" + String(entity.repoId) + "." + String(event.seq);
  const delivery: Inbox.Delivery = {
    event: id,
    repo: {
      repoId: entity.repoId,
      tenantId: entity.tenantId,
      visibility: entity.visibility,
    },
    subject: {
      type: "Release",
      id: event.subject.id,
      title:
        release.name === null || release.name === ""
          ? release.tag
          : release.name,
      url:
        "/repos/" +
        String(entity.repoId) +
        "/releases/tags/" +
        release.tag.split("/").map(encodeURIComponent).join("/"),
    },
    reason: "subscribed",
    involved: null,
    actor:
      event.actor === null
        ? null
        : ActorRef.actorRef(event.actor.accountId, event.actor.ownerId),
    retiredMentionId: null,
    watch: null,
    state: NotifyState.stateFor(
      event,
      id,
      null,
      NotifyState.UNCHANGED,
      "subscribed",
    ),
    look: false,
    admin: false,
    reach: "list",
    at: event.at,
  };
  for (const accountId of members)
    if (accountId !== event.actor?.accountId)
      outbox.put(Notify.inboxDest(accountId), {
        type: "inbox/delivery",
        at: event.at,
        delivery,
      });
}

/** The words `event` changed, as they stand, for those of `members` rewrite() doesn't reach. */
function rewriteWatchers(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
  members: readonly number[],
): void {
  const { sql, entity } = context;
  const number = itemNumber(event);
  const row = number === null ? undefined : IssuesSql.selectRow(sql, number);
  if (number === null || row === undefined) return;
  const delivery = rewriting(
    itemBase(entity, event, row),
    event,
    NotifyState.rewroteFacet(sql, event, false),
  );
  const told = IssuesSql.selectSubscribedOf(sql, number, members);
  for (const id of members)
    if (!told.has(id))
      outbox.put(Notify.inboxDest(id), {
        type: "inbox/delivery",
        at: event.at,
        delivery,
      });
}

/** Tell whom `event` tells. */
function hear(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
): void {
  if (event.subject.kind === "run") putRight(context, event, outbox);
  const told = toldOf(event);
  if (!NotifyRecipients.notifies(event.type, told.length)) return;
  // A mod's issue or comment that only names this one, as a week's list does: on its timeline, and told to nobody,
  // or a list of ninety would tell everyone who ever took part in any of them. Whom a mod mentions, it tells.
  if (
    event.type === "issues.cross_referenced" &&
    event.actor?.accountId === MODS_ID
  )
    return;
  const rest = event.teamMentions?.rest ?? null;
  if (rest !== null)
    enqueueTeamPage(context.sql, {
      seq: event.seq,
      orgId: context.entity.ownerId,
      ...rest,
      tries: 0,
    });
  enqueueTeams(context, teamsByIdOf(event), { seq: event.seq });
  if (event.subject.kind === "run") {
    recordRun(context, event, outbox, told);
    return;
  }
  deliver(context, event, outbox, { kind: "all" });
}

// ---- words edited or deleted ----

/** A delivery that only replaces words already held: no reason, so nothing is told (Inbox.Delivery). */
const rewriting = (
  base: Inbox.Delivery,
  event: Events.Val,
  change: NotifyState.Change,
): Inbox.Delivery => ({
  ...base,
  // Its own event: a delete's recipients have the event itself already.
  event: base.event + ".words",
  reason: null,
  involved: null,
  rewrite: true,
  state: { v: event.seq, ...change },
});

/**
 * A comment or review was edited, deleted or restored: everyone its line may have gone to holds what
 * it says now. That's whoever the item ever subscribed, unsubscribed since or not and whatever its
 * state, its author and assignees, whoever changed it, and the members of the teams it mentioned
 * before. An Inbox that holds none of its words does nothing with this.
 */
function rewrite(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
  /** Null for the event itself; a later page of those subscribed, after this account. */
  after: number | null,
): void {
  const { sql, entity } = context;
  const number = itemNumber(event);
  const row = number === null ? undefined : IssuesSql.selectRow(sql, number);
  if (number === null || row === undefined) return;
  const page = IssuesSql.selectEverSubscribed(
    sql,
    number,
    after ?? 0,
    Notify.PARTICIPANT_PAGE,
  );
  const last = page.at(-1);
  if (page.length === Notify.PARTICIPANT_PAGE && last !== undefined)
    enqueueParticipantPage(sql, { seq: event.seq, after: last, words: true });
  const delivery = rewriting(
    itemBase(entity, event, row),
    event,
    NotifyState.rewroteFacet(sql, event, false),
  );
  const holders = new Set(page);
  if (after === null) {
    holders.add(row.authorId);
    for (const id of IssuesSql.selectAssignees(sql, number)) holders.add(id);
    if (event.actor !== null) holders.add(event.actor.accountId);
    const slugs = Words.teamsIn(Words.priorBody(sql, event.subject) ?? "");
    if (slugs.length > 0 && entity.ownerId === entity.tenantId)
      enqueueTeamPage(sql, {
        seq: event.seq,
        orgId: entity.ownerId,
        slugs,
        after: 0,
        tries: 0,
        words: true,
      });
  }
  for (const id of holders)
    outbox.put(Notify.inboxDest(id), {
      type: "inbox/delivery",
      at: event.at,
      delivery,
    });
}

/**
 * A page of the teams a text mentioned before `event` changed it. Those the item never subscribed
 * hold its words only for the mention, so a text that names its teams no longer takes them back:
 * a later edit wouldn't find them.
 */
function rewriteTeamPage(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
  members: readonly number[],
  slugs: readonly string[],
): void {
  const { sql, entity } = context;
  const number = itemNumber(event);
  const row = number === null ? undefined : IssuesSql.selectRow(sql, number);
  if (number === null || row === undefined) return;
  const text = Words.currentBody(sql, event);
  const named = new Set(Words.teamsIn(text ?? ""));
  const delivery = rewriting(
    itemBase(entity, event, row),
    event,
    NotifyState.rewroteFacet(sql, event, !slugs.every((s) => named.has(s))),
  );
  const told = IssuesSql.selectSubscribedOf(sql, number, members);
  for (const id of members)
    if (!told.has(id))
      outbox.put(Notify.inboxDest(id), {
        type: "inbox/delivery",
        at: event.at,
        delivery,
      });
}

/**
 * A run that failed or timed out (ci-jobs-ops.ts finishedTell), or waits for approval (recordRun's
 * `asks`): it tells exactly whom its payload names, whoever started it among them, with the run as its
 * subject. An approval is asked on the run's pull request where it has one, so a pull request's
 * workflows and its every push are one line; its approval takes that back, and whoever gave it has
 * seen it.
 */
function recordRun(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
  told: readonly Told[],
): void {
  const { entity } = context;
  const runId = event.subject.id;
  const recipients = NotifyRecipients.recipients({
    type: event.type,
    actorId: event.actor?.accountId ?? null,
    authorId: 0,
    assignees: [],
    mentions: [],
    participants: [],
    teamMentions: [],
    // A run has no thread to unsubscribe from: whoever it tells is told.
    unsubscribed: new Set(),
    named: null,
    answers: [],
    unanswered: [],
    told,
  });
  const id = "r" + String(entity.repoId) + "." + String(event.seq);
  const approval = NotifyState.approvalChange(event);
  const pull = event.payload.pull;
  // A failure says its own line. An approval is shown by its pull request's title or its run's, read
  // where they're kept: the event doesn't hold them (events/words.ts).
  const said =
    approval === null
      ? (rejectedIn(context, Number(runId)) ?? event.payload.title)
      : ((typeof pull === "number"
          ? IssuesSql.selectRow(context.sql, pull)?.title
          : CiRunsSql.selectRun(context.sql, entity.repoId, Number(runId))
              ?.title) ?? event.payload.workflow);
  const { environment } = event.payload;
  const its = typeof said === "string" ? said : "Build " + runId;
  // What an environment's reviewer is asked, wherever the line is shown: "Deploy to production: Fix sign-in".
  const title =
    approval !== null && typeof environment === "string"
      ? "Deploy to " + environment + ": " + its
      : its;
  const subject: Inbox.Subject =
    approval !== null && typeof pull === "number"
      ? {
          type: "PullRequest",
          number: pull,
          title,
          url: "/repos/" + String(entity.repoId) + "/pulls/" + String(pull),
        }
      : {
          type: "CheckSuite",
          id: lineOf(event),
          title,
          url: "/repos/" + String(entity.repoId) + "/actions/runs/" + runId,
        };
  const approver =
    event.type === "runs.reviewed" ||
    (event.type === "runs.approved" &&
      told.some((t) => t.accountId === event.actor?.accountId))
      ? event.actor
      : null;
  const all: [number, Inbox.Reason | null][] = [...recipients];
  if (approver !== null) all.push([approver.accountId, null]);
  for (const [accountId, reason] of all)
    outbox.put(Notify.inboxDest(accountId), {
      type: "inbox/delivery",
      at: event.at,
      delivery: {
        event: id,
        repo: {
          repoId: entity.repoId,
          tenantId: entity.tenantId,
          visibility: entity.visibility,
        },
        subject,
        reason,
        involved: null,
        actor:
          event.actor === null
            ? null
            : ActorRef.actorRef(event.actor.accountId, event.actor.ownerId),
        retiredMentionId: null,
        watch: null,
        state: NotifyState.stateFor(
          event,
          id,
          approval,
          NotifyState.UNCHANGED,
          reason,
        ),
        look: reason === null,
        admin: false,
        // A run a stranger's push asked for waits for its approvers' next turn, as anything they do does.
        reach: choiceFor(event, accountId),
        at: event.at,
      },
    });
}

/** The most of a rejection's words a run's line says. */
const REJECTED_MAX = 300;

/**
 * Who kept run `runId` from an environment and why, when its latest attempt was rejected (githost#579): whoever
 * started it hears that, not only that it failed. Read where it's kept, since the event holds no words.
 */
function rejectedIn(
  context: Pick<Repo.Context, "sql" | "entity">,
  runId: number,
): string | undefined {
  const { sql, entity } = context;
  const { repoId } = entity;
  const rejected = CiReviewsSql.selectOfRun(sql, runId).findLast(
    (r) => r.state === "rejected",
  );
  if (rejected === undefined) return undefined;
  const run = CiRunsSql.selectRun(sql, repoId, runId);
  const job = CiRunsSql.selectJob(sql, repoId, rejected.jobId);
  const why = job?.output.summary ?? null;
  if (job?.attempt !== run?.attempt || why === null) return undefined;
  return why.length > REJECTED_MAX ? why.slice(0, REJECTED_MAX) + "…" : why;
}

/** The line a run is told on: a failure's, its workflow's on its branch (finishedTell); else its own. */
const lineOf = (event: Events.Val): string =>
  typeof event.payload.line === "string"
    ? event.payload.line
    : event.subject.id;

/**
 * A pass that puts right its workflow's failures on its branch (finishedTell's `putRight`): each of
 * them whose line that is holds it as seen, quietly, so it's no longer ready for them (githost#730). It
 * stays in their notifications, read; it tells nobody anything, and an Inbox with no such line has
 * nothing to change. At most TELL_MAX of them.
 */
function putRight(
  context: Pick<Repo.Context, "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
): void {
  const { putRight: ids } = event.payload;
  if (!Array.isArray(ids)) return;
  const { entity } = context;
  const id = "r" + String(entity.repoId) + "." + String(event.seq);
  const runId = event.subject.id;
  const accounts = ids
    .filter((a): a is number => typeof a === "number")
    .slice(0, TELL_MAX);
  for (const accountId of accounts)
    outbox.put(Notify.inboxDest(accountId), {
      type: "inbox/delivery",
      at: event.at,
      delivery: {
        event: id,
        repo: {
          repoId: entity.repoId,
          tenantId: entity.tenantId,
          visibility: entity.visibility,
        },
        subject: {
          type: "CheckSuite",
          id: lineOf(event),
          title: "Build " + runId,
          url: "/repos/" + String(entity.repoId) + "/actions/runs/" + runId,
        },
        reason: "ci_activity",
        involved: null,
        actor:
          event.actor === null
            ? null
            : ActorRef.actorRef(event.actor.accountId, event.actor.ownerId),
        retiredMentionId: null,
        watch: null,
        state: { v: event.seq, ...NotifyState.facet("event", "", id) },
        look: false,
        quiet: true,
        admin: false,
        at: event.at,
      },
    });
}

/** A later page of the teams `event` mentions: tells those of `members` nothing else told. */
function recordTeamPage(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
  members: readonly number[],
): void {
  if (event.subject.kind === "run") {
    // An environment's reviewers: those not named themselves, and not kept from approving this run.
    const { except } = event.payload;
    const not = new Set([
      ...toldOf(event).map((t) => t.accountId),
      ...(InboxJson.isIdList(except) ? except : []),
    ]);
    recordRun(
      context,
      event,
      outbox,
      members
        .filter((id) => !not.has(id))
        .map((accountId) => ({
          accountId,
          reason: "approval_requested",
          reach: null,
          mine: event.type === "runs.review_requested",
        })),
    );
    return;
  }
  deliver(context, event, outbox, { kind: "team", members });
}

/** The teams `event` stopped asking to review that others still asked may share members with; empty for any other event. */
function stillAsked(
  sql: Repo.Context["sql"],
  event: Events.Val,
): readonly number[] {
  const number = itemNumber(event);
  return number === null ||
    event.subject.kind === "run" ||
    event.type === "pulls.review_requested"
    ? []
    : // As many as the Tenant expands at once. Past those, a member of two may lose it from their list.
      PullsSql.selectReviewers(sql, number).teams.slice(0, MAX_MENTION_TEAMS);
}

/**
 * A page of a team asked to review a pull request, or no longer (withdrawn, or one of them reviewed it): each
 * member is told as if asked by name, subscribed as they'd be, and it's ready for them until it ends (inbox
 * slots/asks.ts). Not its author, whoever acted, one asked by name, who has their own, nor one of `still`, whom
 * another team still asks (one asked again since included). Its end is quiet, as recordTurn is. A request taken
 * back before its page was read tells nobody.
 */
function recordAskedTeam(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
  members: readonly number[],
  still: ReadonlySet<number>,
): void {
  const { sql, entity } = context;
  const number = itemNumber(event);
  const row = number === null ? undefined : IssuesSql.selectRow(sql, number);
  if (number === null || row === undefined) return;
  const asks = event.type === "pulls.review_requested";
  const now = PullsSql.selectReviewers(sql, number);
  if (asks && !teamsByIdOf(event).some((t) => now.teams.includes(t))) return;
  const others = members.filter(
    (id) =>
      id !== row.authorId &&
      id !== event.actor?.accountId &&
      !now.accounts.includes(id) &&
      !still.has(id),
  );
  if (asks) IssuesSql.subscribe(sql, number, others, "review", event.at);
  const base = itemBase(entity, event, row);
  const delivery: Inbox.Delivery = asks
    ? {
        ...base,
        reason: "review_requested",
        state: NotifyState.stateFor(
          event,
          base.event,
          NotifyState.UNCHANGED,
          NotifyState.flag("review", false, true),
          "review_requested",
        ),
        reach: null,
      }
    : {
        ...base,
        // Its own id: a member who's subscribed was told of the event by its own.
        event: base.event + ".a",
        reason: null,
        involved: null,
        quiet: true,
        state: {
          v: event.seq,
          ...NotifyState.flag("review", true, false),
        },
      };
  for (const id of others)
    outbox.put(Notify.inboxDest(id), {
      type: "inbox/delivery",
      at: event.at,
      delivery,
    });
  if (asks && onAuthor(sql, number))
    recordTurn(context, number, others, true, outbox, event.at);
}

/** Whether pull request `number` waits on its author, as stored. */
function onAuthor(sql: Repo.Context["sql"], number: number): boolean {
  const row = PullsSql.selectRow(sql, number);
  return (
    row !== undefined && PullsSql.waitingOnOf(row.waitingOn).kind === "author"
  );
}

/** A page of the teams asked to review pull request `number`: whose move it is now, for each member. */
function recordTeamTurn(
  context: Pick<Repo.Context, "sql" | "entity">,
  number: number,
  outbox: Notify.Outbox,
  members: readonly number[],
  at: number,
): void {
  recordTurn(
    context,
    number,
    members,
    onAuthor(context.sql, number),
    outbox,
    at,
  );
}

/**
 * Which of an event's people a pass tells: everyone with its first page of participants (`all`), a
 * later page of a mentioned team's members (`team`), a later page of participants, or a page of the
 * repository's watchers.
 */
type Pass =
  | { readonly kind: "all" }
  | { readonly kind: "team"; readonly members: readonly number[] }
  | { readonly kind: "participants"; readonly after: number }
  | { readonly kind: "watchers"; readonly members: readonly number[] };

/** Whether the event closes its item: the last its subscribers hear while it's closed. */
const isClosing = (type: Events.Type): boolean =>
  type === "issues.closed" ||
  type === "pulls.closed" ||
  type === "pulls.merged";

/**
 * Whether `event` is an agent's comment that takes back what it had asked `accountId` there (`asks` false,
 * githost#886). A person's Inbox holds what each asked there, so only the one's is over (githost#1162). An agent's holds the
 * newest alone, so theirs stays there while another agent's question to them is left.
 */
const tookBack = (
  sql: Repo.Context["sql"],
  event: Events.Val,
  number: number,
  accountId: number,
): boolean =>
  event.payload.asks === false &&
  event.actor !== null &&
  mentionsOf(event).includes(accountId) &&
  (!isAgentId(accountId) ||
    !IssuesSql.asksStill(sql, number, accountId, event.actor.accountId));

/**
 * Whom a closing pull request's held runs had asked for approval, each with what that takes back: a
 * run nobody needs stops waiting for them. Empty for any other event. Reopened, its new runs ask again.
 */
function approvalsOver(
  sql: Repo.Context["sql"],
  type: Events.Type,
  number: number,
): Map<number, NotifyState.Change> {
  const out = new Map<number, NotifyState.Change>();
  if (type !== "pulls.closed") return out;
  const head = PullsSql.selectRow(sql, number)?.headOid;
  if (head === undefined) return out;
  const workflows = new Map<number, string[]>();
  for (const run of CiRunsSql.selectWaiting(sql, head))
    for (const id of run.approvers)
      workflows.set(id, [...(workflows.get(id) ?? []), run.workflow]);
  for (const [id, paths] of workflows)
    out.set(id, NotifyState.approvalsOver(paths, head));
  return out;
}

/** An issue's or a pull request's delivery, before whom it tells and what. */
function itemBase(
  entity: Repo.Context["entity"],
  event: Events.Val,
  row: IssuesSql.IssueRow,
): Inbox.Delivery {
  const { template } = event.payload;
  return subjectBase(
    entity,
    row,
    "r" + String(entity.repoId) + "." + String(event.seq),
    event.actor === null
      ? null
      : {
          ...ActorRef.actorRef(event.actor.accountId, event.actor.ownerId),
          ...(typeof template === "string" ? { template } : {}),
        },
    event.at,
  );
}

/** A delivery about issue or pull request `row`, under the delivery's own id. */
function subjectBase(
  entity: Repo.Context["entity"],
  row: IssuesSql.IssueRow,
  id: string,
  actor: Inbox.ActorRef | null,
  at: number,
): Inbox.Delivery {
  const { number } = row;
  const isPull = row.isPull !== 0;
  return {
    event: id,
    repo: {
      repoId: entity.repoId,
      tenantId: entity.tenantId,
      visibility: entity.visibility,
    },
    subject: {
      type: isPull ? "PullRequest" : "Issue",
      number,
      title: row.title,
      url:
        "/repos/" +
        String(entity.repoId) +
        (isPull ? "/pulls/" : "/issues/") +
        String(number),
    },
    reason: null,
    involved: {
      kind: isPull ? "pull" : "issue",
      key: String(number),
      title: row.title,
      authorId: row.authorId,
      updatedAt: row.updatedAt,
    },
    actor,
    retiredMentionId: null,
    watch: null,
    state: null,
    look: false,
    admin: false,
    at,
  };
}

/** An issue's or a pull request's event to whom `pass` tells. */
function deliver(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
  pass: Pass,
): void {
  const number = itemNumber(event);
  if (number === null) return;
  const { sql, entity } = context;
  const row = IssuesSql.selectRow(sql, number);
  if (row === undefined) return;
  // One that's over is named in passing, as in a list of what landed: its timeline says so, and nobody is told.
  if (event.type === "issues.cross_referenced" && row.state !== "open") return;
  const named = namedOf(event);
  const told = toldOf(event);
  const teamMentions =
    pass.kind === "team"
      ? pass.members
      : pass.kind === "all" || pass.kind === "watchers"
        ? (event.teamMentions?.members ?? [])
        : [];
  const only: Inbox.Reason | null =
    pass.kind === "team" ? "team_mention" : null;
  const assignees = IssuesSql.selectAssignees(sql, number);
  // Its subscribers hear it while it's open, and hear it close (subscriptions stop there). What's
  // its assignees' to act on reaches its subscribers only when it has none.
  const subscribersHear =
    NotifyRecipients.heardByParticipants(event.type) &&
    (row.state === "open" || isClosing(event.type)) &&
    !(NotifyRecipients.assigneesFirst(event.type) && assignees.length > 0);
  const page =
    pass.kind !== "team" && pass.kind !== "watchers" && subscribersHear
      ? IssuesSql.selectSubscribers(
          sql,
          number,
          pass.kind === "participants" ? pass.after : 0,
          Notify.PARTICIPANT_PAGE,
        )
      : [];
  const input: NotifyRecipients.Input = {
    type: event.type,
    actorId: event.actor?.accountId ?? null,
    authorId: row.authorId,
    assignees,
    mentions: mentionsOf(event),
    answers: answersOf(event),
    unanswered: unansweredOf(event),
    participants: page,
    unsubscribed: IssuesSql.selectUnsubscribed(sql, number, [
      row.authorId,
      ...assignees,
    ]),
    teamMentions,
    named,
    handedBack: event.payload.handedFrom !== undefined,
    told,
  };
  const recipients = NotifyRecipients.recipients(input);
  // A later page tells only those its participants add: everyone else was told with the event.
  const already =
    pass.kind === "participants"
      ? NotifyRecipients.recipients({ ...input, participants: [] })
      : null;
  const last = page.at(-1);
  if (page.length === Notify.PARTICIPANT_PAGE && last !== undefined)
    enqueueParticipantPage(sql, { seq: event.seq, after: last.accountId });
  const base = itemBase(entity, event, row);
  const change = NotifyState.subjectChange(sql, event, row);
  const over = approvalsOver(sql, event.type, number);
  const stateOf = (
    accountId: number,
    reason: Inbox.Reason | null,
  ): Inbox.SlotState => {
    const own =
      // A review given answers the request for it: their ask ends (inbox slots/asks.ts).
      event.type === "pulls.review_submitted" &&
      accountId === event.actor?.accountId
        ? NotifyState.facet("review", "1", "0")
        : accountId === named
          ? NotifyState.namedChange(event.type)
          : tookBack(sql, event, number, accountId)
            ? NotifyState.TAKEN_BACK
            : (over.get(accountId) ?? NotifyState.UNCHANGED);
    return NotifyState.stateFor(
      event,
      base.event,
      change,
      accountId === event.actor?.accountId && NotifyState.isWriting(event.type)
        ? NotifyState.both(own, NotifyState.ANSWERED)
        : own,
      reason,
    );
  };
  if (pass.kind === "watchers") {
    // Told already: by the event itself, or as the item's subscribers. Unsubscribed from it: silent.
    const own = IssuesSql.selectSubscriptionsOf(sql, number, pass.members);
    for (const accountId of pass.members) {
      const subscribed = own.get(accountId);
      if (
        accountId === event.actor?.accountId ||
        recipients.has(accountId) ||
        subscribed === false ||
        (subscribed === true && subscribersHear)
      )
        continue;
      outbox.put(Notify.inboxDest(accountId), {
        type: "inbox/delivery",
        at: event.at,
        delivery: {
          ...base,
          // Watching isn't taking part: the item isn't their work.
          involved: null,
          reason: "subscribed",
          state: stateOf(accountId, "subscribed"),
          reach: "list",
        },
      });
    }
    return;
  }
  for (const [accountId, reason] of recipients) {
    if (only !== null && reason !== only) continue;
    if (already?.has(accountId) === true) continue;
    outbox.put(Notify.inboxDest(accountId), {
      type: "inbox/delivery",
      at: event.at,
      delivery: {
        ...base,
        reason,
        state: stateOf(accountId, reason),
        reach: choiceFor(event, accountId),
      },
    });
  }
  // Asked to approve its runs and told nothing else of the close: only that they no longer wait.
  if (pass.kind === "all")
    for (const [accountId, approvals] of over)
      if (!recipients.has(accountId) && accountId !== event.actor?.accountId)
        outbox.put(Notify.inboxDest(accountId), {
          type: "inbox/delivery",
          at: event.at,
          delivery: {
            ...base,
            reason: "approval_requested",
            state: NotifyState.stateFor(
              event,
              base.event,
              approvals,
              NotifyState.UNCHANGED,
              "approval_requested",
            ),
            reach: choiceFor(event, accountId),
          },
        });
  // The actor's own change is a look: their thread on the item is read up to it. Not a reference
  // from another repository: its writer acted there, and may not read here (issues-xref.ts). Nor a
  // retired agent's work handed on: done as its heir, who hasn't seen it, and whose look would read
  // the agent's own unheard line, passed to them just before (heir/handoff-ops.ts), unsettled. Nor
  // an issue unblocked: its actor closed another issue, and hasn't seen this one for it.
  if (
    event.actor !== null &&
    pass.kind === "all" &&
    input.handedBack !== true &&
    !NotifyRecipients.assigneesFirst(event.type) &&
    !(
      event.type === "issues.cross_referenced" &&
      event.payload["from"] !== "here"
    )
  )
    outbox.put(Notify.inboxDest(event.actor.accountId), {
      type: "inbox/delivery",
      at: event.at,
      delivery: {
        ...base,
        look: true,
        state: stateOf(event.actor.accountId, null),
      },
    });
}

export type {
  NamedPageMessage,
  ParticipantPageMessage,
  TeamPageMessage,
  WatcherPageMessage,
};
export {
  enqueueTeams,
  recordTeamTurn,
  enqueueNamedPage,
  enqueueTeamPage,
  record,
  recordNamedPage,
  recordAskedTeam,
  recordParticipantPage,
  recordTeamPage,
  recordTurn,
  recordConflict,
  recordYours,
  recordWatcherPage,
  rewriteTeamPage,
  stillAsked,
};
