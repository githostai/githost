// Ingest: a batch of ≤ MAX_DELIVER_EVENTS from one stream, applied in
// order and once, in one transaction. Account's stream (auth → repo) and each Repo's stream (repo)
// deliver here with an ack in the answer: `acked` lets the sender prune. Seqs may skip (a Repo's
// stream numbers items log seq x SLOTS); each past the ack is applied in order. An event the Tenant can't apply (a contract bug between versions, or one
// that throws, such as a CHECK its row breaks) is rolled back alone, recorded in `refused` and acked
// past, and kept whole: `POST /ingest/replay` applies it again once a deploy has fixed the cause.
// An event that narrows someone's authority never leaves the old, wider authority standing: one that
// throws denies its agent (fails closed) or, where it can't, stalls the stream as before (AUTHORITY).
import * as SavedNames from "../../saved-names/saved-names.ts";
import * as NamesKeptSql from "../names-kept/names-kept-sql.ts";
import { errorText, failureLine } from "@githost/lib/failure-line";
import type * as DefaultChecks from "../../default-checks/default-checks.ts";
import * as ReviewsOps from "../reviews/reviews-ops.ts";
import { WIKI_PAGE_TEXT } from "@githost/directory/wiki-pages";
import { causeOfWire } from "@githost/lib/causes";
import { HttpError } from "@githost/lib/http-error";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as AuditActs from "../audit-acts.ts";
import * as DeletedIssuesOps from "../deleted-issues/deleted-issues-ops.ts";
import * as DeletedIssuesSql from "../deleted-issues/deleted-issues-sql.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as FactsOps from "../facts/facts-ops.ts";
import { ZERO_OID } from "../../refs/refs.ts";
import * as FeedTitles from "../feed/feed-titles.ts";
import * as FeedSql from "../feed/feed-sql.ts";
import * as OrgHooksActor from "../org-hooks/org-hooks-actor.ts";
import * as MadeOps from "../reach/made-ops.ts";
import { standingOf } from "../reach/agent-standing.ts";
import * as ReachAskersOps from "../reach/reach-askers-ops.ts";
import * as AccessSetOps from "../reach/access-set-ops.ts";
import * as AccessSetSql from "../reach/access-set-sql.ts";
import * as ReachOps from "../reach/reach-ops.ts";
import * as Reach from "../reach/reach.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import * as TeamRanksOps from "../reach/team-ranks-ops.ts";
import * as ReviewsActor from "../reviews/reviews-actor.ts";
import * as ReviewsSql from "../reviews/reviews-sql.ts";
import * as AskedForOps from "../asked-for/asked-for-ops.ts";
import * as AskedForSql from "../asked-for/asked-for-sql.ts";
import * as WikiTextSql from "../wiki-text/wiki-text-sql.ts";
import { ADDRESS_MAX } from "@githost/lib/offer";
import * as NeedsOps from "../needs/needs-ops.ts";
import * as OutcomesOps from "../outcomes/outcomes-ops.ts";
import * as OutcomesSql from "../outcomes/outcomes-sql.ts";
import type * as Outcomes from "../outcomes/outcomes.ts";
import * as OrgStandsActor from "../org-stands/org-stands-actor.ts";
import * as RepoStandsActor from "../repo-stands/repo-stands-actor.ts";
import * as RetentionOps from "../retention/retention-ops.ts";
import * as TenantSql from "../tenant-sql.ts";
import type * as Tenant from "../tenant.ts";
import * as AgentTimeOps from "../agent-time/agent-time-ops.ts";
import * as UsageActor from "../usage/usage-actor.ts";
import * as UsageOps from "../usage/usage-ops.ts";
import { isAgentId } from "@githost/directory/read";
import { isAgentSize } from "@githost/lib/agent-size";
import { isIdleMinutes, isMachineState } from "@githost/lib/machine-state";
import { countItems } from "@githost/lib/row-meter-part";
import { excerptIn } from "../../events/excerpt.ts";
import * as ViewsOps from "../views/views-ops.ts";
import * as WaitingOps from "../waiting/waiting-ops.ts";
import * as WaitingActor from "../waiting/waiting-actor.ts";
import type * as Directory from "../directory/directory.ts";
import * as Reviews from "../reviews/reviews.ts";
import type * as Usage from "../usage/usage.ts";
import * as TimelineSql from "../timeline/timeline-sql.ts";
import * as Listing from "../listing/listing.ts";
import * as ListingGoal from "../listing/listing-goal.ts";
import * as LimitLiftedActor from "../limit-lifted/limit-lifted-actor.ts";
import * as ListingSql from "../listing/listing-sql.ts";
import * as OrgCodespacesActor from "../org-codespaces/org-codespaces-actor.ts";
import * as RecoveredOps from "./recovered-ops.ts";
import * as RetiredSql from "../listing/retired-sql.ts";
import * as SpendOps from "../listing/spend-ops.ts";
import * as Spent from "../spent/spent.ts";
import * as MachineTimeActor from "../machine-time/machine-time-actor.ts";
import * as IngestSql from "./ingest-sql.ts";
import * as Ingest from "./ingest.ts";
import {
  MAX_DELIVER_EVENTS,
  SEARCH_TEXT,
  type AgentOffline,
  type AgentStopped,
  type DeliverAnswer,
  type StreamEvent,
  type StreamRef,
  type Subject,
} from "./ingest.ts";

// ---- reading a body ----

type Json = Readonly<Record<string, unknown>>;

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v);
const isStr = (v: unknown): v is string => typeof v === "string";

/** A feed event's subject, or null where it's absent or malformed. */
function parseSubject(v: unknown): Subject | null {
  if (typeof v !== "object" || v === null) return null;
  const kind: unknown = Reflect.get(v, "kind");
  const id: unknown = Reflect.get(v, "id");
  return isStr(kind) && isStr(id) ? { kind, id } : null;
}
const isIntOrNull = (v: unknown): v is number | null => v === null || isInt(v);
/** A row's last push: null, or the ref and who pushed it. */
const isLastPush = (v: unknown): v is Directory.LastPush | null =>
  v === null || (isObject(v) && isStr(v.ref) && isIntOrNull(v.accountId));
const isStored = (v: unknown): v is Usage.Stored =>
  isObject(v) && isInt(v.bytes) && isInt(v.at);
const isIds = (v: unknown): v is readonly number[] =>
  Array.isArray(v) && v.every(isInt);
const isVisibility = (v: unknown): v is Directory.Visibility =>
  v === "public" || v === "private" || v === "internal";
const isAccountKind = (v: unknown): v is Directory.AccountKind =>
  v === "User" || v === "Organization" || v === "Bot";

function parseStream(v: unknown): StreamRef | null {
  if (!isObject(v) || !isInt(v.id)) return null;
  if (v.kind !== "repo" && v.kind !== "account") return null;
  if (v.epoch === undefined) return { kind: v.kind, id: v.id };
  if (!isInt(v.epoch) || v.epoch < 0) return null;
  return { kind: v.kind, id: v.id, epoch: v.epoch };
}

function parseReview(v: unknown): Reviews.Entry | null {
  if (
    !isObject(v) ||
    !isInt(v.repoId) ||
    !isInt(v.number) ||
    (v.kind !== "issue" && v.kind !== "pull") ||
    (v.state !== "open" && v.state !== "closed" && v.state !== "merged") ||
    !isStr(v.title) ||
    !isInt(v.authorId) ||
    !isIds(v.involved) ||
    !isIds(v.assignees) ||
    !isIds(v.requested) ||
    !isIds(v.labelIds) ||
    v.labelIds.length > Reviews.MAX_LABELS ||
    !isIntOrNull(v.parent) ||
    !isIntOrNull(v.typeId) ||
    !isInt(v.createdAt) ||
    !isInt(v.updatedAt) ||
    !isIntOrNull(v.closedAt) ||
    !isIntOrNull(v.mergedAt)
  )
    return null;
  const queue = v.kind === "pull" ? queueOf(v.queue) : null;
  if (queue === undefined) return null;
  // `comments`, `pull`, `milestone`, `authorRelation`, `blocked` and `blocking` came later: an entry sent without them is still one.
  const pull = v.kind === "pull" ? ReviewsOps.parsePull(v.pull) : null;
  return {
    repoId: v.repoId,
    number: v.number,
    kind: v.kind,
    state: v.state,
    title: v.title,
    authorId: v.authorId,
    authorRelation: Reviews.relationOf(v.authorRelation),
    involved: v.involved,
    assignees: v.assignees,
    requested: v.requested,
    labelIds: v.labelIds,
    parent: v.parent,
    blocked: typeof v.blocked === "boolean" ? v.blocked : null,
    blocking: typeof v.blocking === "boolean" ? v.blocking : null,
    typeId: v.typeId,
    createdAt: v.createdAt,
    updatedAt: v.updatedAt,
    closedAt: v.closedAt,
    mergedAt: v.mergedAt,
    milestone: isInt(v.milestone) ? v.milestone : null,
    comments: isInt(v.comments) ? v.comments : 0,
    pull,
    queue,
  };
}

/** What a review/blocks says of each issue; null when it doesn't read. */
function blocksOf(v: unknown): readonly Reviews.Blocks[] | null {
  if (!Array.isArray(v) || v.length > Reviews.MAX_BLOCKS) return null;
  const out: Reviews.Blocks[] = [];
  for (const i of v as readonly unknown[]) {
    if (
      !isObject(i) ||
      !isInt(i.number) ||
      typeof i.blocked !== "boolean" ||
      typeof i.blocking !== "boolean"
    )
      return null;
    out.push({ number: i.number, blocked: i.blocked, blocking: i.blocking });
  }
  return out;
}

/** A pull's queue entry, or null for none; undefined when it doesn't read. */
function queueOf(v: unknown): Reviews.Queue | null | undefined {
  if (v === null) return null;
  return isObject(v) &&
    isStr(v.base) &&
    isInt(v.seq) &&
    (v.state === "queued" ||
      v.state === "building" ||
      v.state === "landing" ||
      v.state === "failed") &&
    isInt(v.enqueuedAt)
    ? { base: v.base, seq: v.seq, state: v.state, enqueuedAt: v.enqueuedAt }
    : undefined;
}

/** What a spend went to; undefined when it doesn't read. Told before githost said it, there's none. */
function spentOnOf(v: unknown): Spent.On[] | undefined {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > Spent.MAX_TOLD) return undefined;
  const out: Spent.On[] = [];
  for (const o of v) {
    if (!isObject(o) || !isStr(o.goal) || o.goal.length > Spent.MAX_GOAL)
      return undefined;
    if (!isInt(o.microUsd) || o.microUsd < 0) return undefined;
    out.push({ goal: o.goal, microUsd: o.microUsd });
  }
  return out;
}

/** A cause's and an about id's longest. */
const MAX_STOPPED = 100;

const isShort = (s: unknown): s is string =>
  isStr(s) && s !== "" && s.length <= MAX_STOPPED;

/** What would put a stop right, or whose Claude sign-in it is; undefined when it doesn't read. */
function aboutOf(v: unknown): AgentStopped["about"] | undefined {
  if (!isObject(v)) return undefined;
  const { kind, id } = v;
  const of = v.of ?? null;
  return (kind === "account" || kind === "runner") &&
    isShort(id) &&
    isIntOrNull(of)
    ? kind === "runner"
      ? { kind, id, of }
      : { kind, id }
    : undefined;
}

/** What stopped an agent, or null for nothing; undefined when it doesn't read. */
function stoppedOf(v: unknown): AgentStopped | null | undefined {
  if (v === null) return null;
  if (!isObject(v)) return undefined;
  const about = aboutOf(v.about);
  return about !== undefined &&
    isShort(v.cause) &&
    isInt(v.since) &&
    isIntOrNull(v.until)
    ? {
        cause: v.cause,
        about,
        since: v.since,
        until: v.until,
      }
    : undefined;
}

/** A computer's name as its owner may give it, and more. */
const MAX_COMPUTER = 200;

/** The computer an agent waits for, or null for none, as an Account that doesn't say it yet has it; undefined when it doesn't read. */
function offlineOf(v: unknown): AgentOffline | null | undefined {
  if (v === null || v === undefined) return null;
  return isObject(v) &&
    isStr(v.computer) &&
    v.computer !== "" &&
    v.computer.length <= MAX_COMPUTER &&
    isInt(v.since)
    ? {
        account: isInt(v.account) ? v.account : null,
        computer: v.computer,
        since: v.since,
      }
    : undefined;
}

/** The window an agent is asleep in; undefined for none, or in a shape this doesn't know. */
function windowOf(v: unknown): Listing.WindowKept | undefined {
  return isObject(v) &&
    isInt(v.account) &&
    isStr(v.computer) &&
    v.computer !== "" &&
    v.computer.length <= MAX_COMPUTER
    ? { account: v.account, computer: v.computer }
    : undefined;
}

/** A repository's milestone: its number, its title, and whether it's deleted. */
function milestoneOf(v: unknown): Reviews.Milestone | null {
  return isObject(v) &&
    isInt(v.number) &&
    isStr(v.title) &&
    v.title !== "" &&
    typeof v.deleted === "boolean"
    ? { number: v.number, title: v.title, deleted: v.deleted }
    : null;
}

/** A repository's label: a name, six hex digits of color, and whether it's deleted. */
function labelOf(v: unknown): Reviews.Label | null {
  return isObject(v) &&
    isInt(v.labelId) &&
    isStr(v.name) &&
    v.name !== "" &&
    isStr(v.color) &&
    /^[0-9a-f]{6}$/.test(v.color) &&
    typeof v.deleted === "boolean"
    ? {
        labelId: v.labelId,
        name: v.name,
        color: v.color,
        deleted: v.deleted,
      }
    : null;
}

const BRANCH_STATES = ["passing", "failing", "none"] as const;
const NEWER = ["checking", "unchecked"] as const;

/** Whether a default branch passes, as repo/checks carries it. */
function checksOf(v: unknown): DefaultChecks.Val | null {
  if (!isObject(v)) return null;
  const state = BRANCH_STATES.find((s) => s === v.state);
  const newer = v.newer === null ? null : NEWER.find((n) => n === v.newer);
  const check = v.check === null ? null : checkOf(v.check);
  const on = v.on === null ? null : onOf(v.on);
  const last = lastOf(v.last);
  const others = othersOf(v.others);
  return state !== undefined &&
    newer !== undefined &&
    check !== undefined &&
    on !== undefined &&
    isIntOrNull(v.since) &&
    (v.commit === null || isStr(v.commit))
    ? {
        state,
        since: v.since,
        commit: v.commit,
        check,
        newer,
        on,
        ...(last === undefined ? {} : { last }),
        ...(others === undefined ? {} : { others }),
      }
    : null;
}

const AGAIN = ["running", "no"] as const;

/** The named check's last failure: nothing where it isn't told, as by a repository a release behind. */
function lastOf(v: unknown): DefaultChecks.Last | undefined {
  if (
    !isObject(v) ||
    !isStr(v.commit) ||
    !isIntOrNull(v.at) ||
    !(v.url === null || isStr(v.url)) ||
    !isIntOrNull(v.run)
  )
    return undefined;
  const again = AGAIN.find((a) => a === v.again) ?? null;
  const workflow = isInt(v.workflow) ? v.workflow : null;
  return {
    commit: v.commit,
    at: v.at,
    url: v.url,
    run: v.run,
    workflow,
    byHand: isStr(v.byHand) ? v.byHand : null,
    again,
  };
}

/** What else stands failed: nothing where it isn't told, as `last` is. */
function othersOf(v: unknown): DefaultChecks.Others | undefined {
  return isObject(v) &&
    isInt(v.count) &&
    Array.isArray(v.names) &&
    v.names.every(isStr)
    ? { count: v.count, names: v.names, running: v.running === true }
    : undefined;
}

function checkOf(v: unknown): DefaultChecks.Check | undefined {
  return isObject(v) &&
    isStr(v.name) &&
    (v.url === null || isStr(v.url)) &&
    isIntOrNull(v.run)
    ? { name: v.name, url: v.url, run: v.run }
    : undefined;
}

function onOf(v: unknown): DefaultChecks.On | undefined {
  return isObject(v) &&
    isInt(v.number) &&
    isStr(v.title) &&
    typeof v.isPull === "boolean"
    ? {
        number: v.number,
        title: v.title,
        isPull: v.isPull,
        ...(isIds(v.assigned) ? { assigned: v.assigned } : {}),
        ...(isInt(v.fix) ? { fix: v.fix } : {}),
      }
    : undefined;
}

/**
 * A review/upsert's text, bounded here too (what a sender sends is never more than the index
 * keeps): the body first, then the comments in what's left of SEARCH_TEXT. Null when it isn't one.
 */
function reviewTextOf(v: unknown): Reviews.Text | null {
  if (
    typeof v !== "object" ||
    v === null ||
    !("body" in v) ||
    !("comments" in v) ||
    !isStr(v.body) ||
    !isStr(v.comments)
  )
    return null;
  const body = v.body.slice(0, SEARCH_TEXT);
  return {
    body,
    comments: v.comments.slice(0, SEARCH_TEXT - body.length),
  };
}

/** What a repo/saved-names says is saved there; null when any of it doesn't fit. */
function savedNamesOf(v: unknown): readonly SavedNames.Saved[] | null {
  if (!Array.isArray(v) || v.length > SavedNames.MAX_NAMES) return null;
  const names = v.flatMap((n: unknown): SavedNames.Saved[] =>
    isObject(n) &&
    SavedNames.isKind(n.kind) &&
    isStr(n.name) &&
    isStr(n.place) &&
    isIntOrNull(n.at) &&
    isIntOrNull(n.byId)
      ? [
          {
            kind: n.kind,
            name: n.name,
            place: n.place,
            at: n.at,
            byId: n.byId,
          },
        ]
      : [],
  );
  return names.length === v.length ? names : null;
}

/** Who a review/upsert adds: its mentions, at most the Repo's 50 a text, and a comment's author. */
function addedOf(v: unknown): Reviews.PeopleAdded | null {
  return isObject(v) &&
    isIds(v.mentioned) &&
    v.mentioned.length <= MAX_ADDED_MENTIONS &&
    isIntOrNull(v.commenter)
    ? { mentioned: v.mentioned, commenter: v.commenter }
    : null;
}

/** The most mentions one event adds: the Repo's 50 a text (issues-parse.ts MENTIONS_MAX). */
const MAX_ADDED_MENTIONS = 50;

/** A run's compact states (auth's Session.Compact). */
const RUN_STATES: readonly Listing.RunState[] = [
  "starting",
  "running",
  "asleep",
  "stopping",
  "ended",
  "unheard",
  "none",
];
/** The longest goal a run fact carries, in words or a repository's full name and an issue's number. */
const MAX_GOAL = 1024;
/** The longest `asksOn` or `asksThing` a run may carry: a kind, or `commit/<sha>` at most. */
const MAX_ASK_PART = 200;
/** The longest model id or effort a model fact carries, and the most models its cap names. */
const MAX_MODEL = 128;
const MAX_MODELS = 64;

function isModelOrNull(v: unknown): v is string | null {
  return v === null || (isStr(v) && v !== "" && v.length <= MAX_MODEL);
}

/** GitHub's events one of a repository's is at most (webhooks-events.ts: 3 today). */
const MAX_TOLD = 8;
const isTold = (v: unknown): v is Ingest.RepoHooksEvent["events"][number] =>
  isObject(v) && isStr(v.event) && (v.action === null || isStr(v.action));

/**
 * Once an agent is both retired and ended here, its place among members and teams goes, its roles, and what lists
 * it as its maker's (docs/contributing/access.md). Retired with a session open, it only stands here stopped until
 * that's over, and the push that saves what it hadn't pushed needs the role it had (can.ts checkStopped,
 * githost#780). One revoked alone keeps them, for a restore. Said again, it changes nothing.
 */
function retiredLeaves(
  context: Tenant.Context,
  accountId: number,
  at: number,
): void {
  const { sql } = context;
  if (
    ReachSql.selectStanding(sql, accountId)?.state !== "ended" ||
    DirectorySql.selectRetiredAt(sql, accountId) === null
  )
    return;
  if (
    AuditActs.following(context, at, "retired", () =>
      ReachSql.removeMember(sql, accountId, "now"),
    ) !== undefined
  )
    ReachAskersOps.changed(context);
  MadeOps.gone(context, accountId);
  AccessSetOps.retired(context, accountId, at);
  // And every other organization's that counts it as a member.
  ViewsOps.retired(context, accountId, Date.now());
}

/** The most candidates one closed issue sends: one a comment, of the last ones (issue-offers.ts). */
const MAX_OFFERS = 5;
/** Past these a comment's words, addresses or picture's description are no offer of ours. */
const MAX_OFFER_WORDS = 400;

/** What an agent did of an issue it closed by itself; undefined for none said, and where it doesn't read. */
function didIn(v: unknown): Outcomes.Did | undefined {
  if (!isObject(v)) return undefined;
  const { commit, comment } = v;
  return {
    commit: isStr(commit) && /^[0-9a-f]{40,64}$/.test(commit) ? commit : null,
    comment: isInt(comment) ? comment : null,
  };
}

/** What a closed issue's comments offer; undefined for none said, and where it doesn't read. Bounded here too, as it's kept. */
function offersIn(v: unknown): Outcomes.Offered[] | undefined {
  if (!Array.isArray(v) || v.length > MAX_OFFERS) return undefined;
  const out: Outcomes.Offered[] = [];
  for (const o of v) {
    if (
      !isObject(o) ||
      !isInt(o.authorId) ||
      !isStr(o.words) ||
      !isStr(o.href) ||
      o.words.length > MAX_OFFER_WORDS ||
      o.href.length > ADDRESS_MAX
    )
      return undefined;
    const { image } = o;
    const picture =
      isObject(image) &&
      isStr(image.src) &&
      isStr(image.alt) &&
      image.src.length <= ADDRESS_MAX
        ? { src: image.src, alt: image.alt.slice(0, MAX_OFFER_WORDS) }
        : null;
    out.push({
      authorId: o.authorId,
      words: o.words,
      href: o.href,
      image: picture,
      comment: isInt(o.comment) ? o.comment : null,
      pull: isInt(o.pull) ? o.pull : null,
    });
  }
  return out;
}

/** One event, or null when it isn't one this version knows how to apply. */
function parseEvent(v: unknown): StreamEvent | null {
  if (!isObject(v) || !isInt(v.seq) || !isInt(v.at) || !isStr(v.type))
    return null;
  const base = { seq: v.seq, at: v.at };
  switch (v.type) {
    case "account/created":
      return isInt(v.accountId) &&
        isStr(v.login) &&
        isAccountKind(v.kind) &&
        isIntOrNull(v.ownerId) &&
        isStr(v.name) &&
        (v.createdAt === undefined || isInt(v.createdAt))
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            login: v.login,
            kind: v.kind,
            ownerId: v.ownerId,
            name: v.name,
            createdAt: v.createdAt,
          }
        : null;
    case "account/renamed":
      return isInt(v.accountId) && isStr(v.login)
        ? { ...base, type: v.type, accountId: v.accountId, login: v.login }
        : null;
    case "account/profile":
      return isInt(v.accountId) && isStr(v.name)
        ? { ...base, type: v.type, accountId: v.accountId, name: v.name }
        : null;
    case "account/deleted":
    case "account/revoked":
      return isInt(v.accountId)
        ? { ...base, type: v.type, accountId: v.accountId }
        : null;
    case "account/retired":
      return isInt(v.accountId) && (v.by === undefined || isIntOrNull(v.by))
        ? { ...base, type: v.type, accountId: v.accountId, by: v.by }
        : null;
    case "account/run": {
      const state = RUN_STATES.find((r) => r === v.state);
      const stopped = stoppedOf(v.stopped);
      const offline = offlineOf(v.offline);
      return isInt(v.accountId) &&
        stopped !== undefined &&
        offline !== undefined &&
        state !== undefined &&
        isIntOrNull(v.since) &&
        (v.session === null || (isStr(v.session) && v.session !== "")) &&
        isIntOrNull(v.resting) &&
        (v.cause === null || isStr(v.cause)) &&
        (v.last === null || (isStr(v.last) && v.last !== "")) &&
        isIntOrNull(v.asks) &&
        isIntOrNull(v.asksAt) &&
        isIntOrNull(v.answered) &&
        isIntOrNull(v.answeredAt) &&
        (v.asksOn === null ||
          (isStr(v.asksOn) && v.asksOn.length <= MAX_ASK_PART)) &&
        isIntOrNull(v.asksRepo) &&
        (v.asksThing === null ||
          (isStr(v.asksThing) && v.asksThing.length <= MAX_ASK_PART)) &&
        (v.asksMachine === null ||
          (isStr(v.asksMachine) && v.asksMachine.length <= MAX_ASK_PART)) &&
        (v.asksMachineName === null ||
          (isStr(v.asksMachineName) &&
            v.asksMachineName.length <= MAX_ASK_PART)) &&
        (v.goal === null || (isStr(v.goal) && v.goal.length <= MAX_GOAL))
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            state,
            since: v.since,
            session: v.session,
            resting: v.resting,
            // Said in a shape this doesn't know, it isn't known.
            rests: Listing.restsOf(v.rests),
            // A cause this table doesn't have yet is read as none.
            cause: causeOfWire(v.cause),
            last: v.last,
            ...(v.unbegun === true ? { unbegun: true } : {}),
            asks: v.asks,
            asksAt: v.asks === null ? null : v.asksAt,
            asksOn: v.asks === null ? null : v.asksOn,
            asksRepo: v.asks === null ? null : v.asksRepo,
            asksThing: v.asks === null ? null : v.asksThing,
            asksMachine: v.asks === null ? null : v.asksMachine,
            asksMachineName: v.asks === null ? null : v.asksMachineName,
            ...(v.asks !== null && v.asksLasts === true
              ? { asksLasts: true }
              : {}),
            // Longer than auth cuts them, they aren't kept: the row says nothing of what was asked, and the rest stands.
            ...(v.asks !== null &&
            v.asksLasts === true &&
            isStr(v.asksWords) &&
            v.asksWords.length <= MAX_ASK_PART
              ? { asksWords: v.asksWords }
              : {}),
            answered: v.answered,
            answeredAt: v.answeredAt,
            // Not said, it isn't known, so nothing is made of it.
            waits: v.waits !== false,
            goal: v.goal,
            stopped,
            offline,
            trying: Listing.tryingOf(v.trying),
            window: windowOf(v.window),
          }
        : null;
    }
    case "account/spend": {
      const on = spentOnOf(v.on);
      return isInt(v.accountId) &&
        isInt(v.spent) &&
        v.spent >= 0 &&
        isIntOrNull(v.budget) &&
        isInt(v.allotted) &&
        v.allotted >= 0 &&
        isIntOrNull(v.exhaustedAt) &&
        isInt(v.own) &&
        v.own >= 0 &&
        isIntOrNull(v.ownSince) &&
        on !== undefined
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            spent: v.spent,
            budget: v.budget,
            allotted: v.allotted,
            exhaustedAt: v.exhaustedAt,
            own: v.own,
            ownSince: v.ownSince,
            ...(isInt(v.usedAt) ? { usedAt: v.usedAt } : {}),
            on,
          }
        : null;
    }
    case "account/machine": {
      const m: unknown = v.machine;
      if (!isInt(v.accountId)) return null;
      if (m === null)
        return { ...base, type: v.type, accountId: v.accountId, machine: null };
      if (typeof m !== "object") return null;
      const size: unknown = Reflect.get(m, "size");
      const state: unknown = Reflect.get(m, "state");
      const since: unknown = Reflect.get(m, "since");
      const idle: unknown = Reflect.get(m, "idleMinutes");
      const repoId: unknown = Reflect.get(m, "repoId");
      const loginOf: unknown = Reflect.get(m, "loginOf");
      return isAgentSize(size) &&
        isMachineState(state) &&
        isInt(since) &&
        (idle === null || isIdleMinutes(idle)) &&
        isIntOrNull(repoId) &&
        isIntOrNull(loginOf)
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            machine: { size, state, since, idleMinutes: idle, repoId, loginOf },
          }
        : null;
    }
    case "account/answered": {
      const about = aboutOf(v.about);
      return isInt(v.accountId) &&
        about !== undefined &&
        isIntOrNull(v.waited) &&
        isInt(v.answeredAt)
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            about,
            waited: v.waited,
            answeredAt: v.answeredAt,
          }
        : null;
    }
    case "account/model": {
      const allowed = v.modelsAllowed;
      const models = Array.isArray(allowed)
        ? allowed.filter((m): m is string => m !== null && isModelOrNull(m))
        : null;
      return isInt(v.accountId) &&
        isModelOrNull(v.model) &&
        isModelOrNull(v.effort) &&
        isModelOrNull(v.effortMax) &&
        (allowed === null ||
          (Array.isArray(allowed) &&
            allowed.length <= MAX_MODELS &&
            models?.length === allowed.length))
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            model: v.model,
            effort: v.effort,
            modelsAllowed: models,
            effortMax: v.effortMax,
          }
        : null;
    }
    case "account/goal": {
      const state = ListingGoal.STATES.find((g) => g === v.state);
      const claim = v.claim === null ? null : ListingGoal.claimOf(v.claim);
      const lastCall =
        v.lastCall === null ? null : ListingGoal.callOf(v.lastCall);
      return isInt(v.accountId) &&
        state !== undefined &&
        isStr(v.sentence) &&
        v.sentence.length <= ListingGoal.MAX_WORDS &&
        isInt(v.setBy) &&
        isInt(v.setAt) &&
        claim !== undefined &&
        lastCall !== undefined
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            state,
            sentence: v.sentence,
            // Never a reason to refuse the goal: search goes by its first line then.
            ...(isStr(v.words) && v.words.length <= ListingGoal.MAX_WHOLE
              ? { words: v.words }
              : {}),
            setBy: v.setBy,
            setAt: v.setAt,
            claim,
            lastCall,
            // A fact told before facts carried it has none.
            version: isInt(v.version) ? v.version : null,
            ...(isStr(v.unreadIn) && v.unreadIn !== ""
              ? { unreadIn: v.unreadIn }
              : {}),
          }
        : null;
    }
    case "account/plan":
      return isInt(v.accountId) && (v.assigned === null || isStr(v.assigned))
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            assigned: v.assigned,
          }
        : null;
    case "account/deletion": {
      const d = v.deletion;
      if (!isInt(v.accountId)) return null;
      if (d === null)
        return {
          ...base,
          type: v.type,
          accountId: v.accountId,
          deletion: null,
        };
      return isObject(d) && isInt(d.at) && isInt(d.by) && isInt(d.until)
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            deletion: { at: d.at, by: d.by, until: d.until },
          }
        : null;
    }
    case "account/caps":
      return isInt(v.accountId) && isInt(v.repositories) && v.repositories > 0
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            repositories: v.repositories,
          }
        : null;
    case "account/chain": {
      const ids = Array.isArray(v.chain) ? v.chain.filter(isInt) : [];
      return isInt(v.accountId)
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            chain:
              Array.isArray(v.chain) &&
              ids.length === v.chain.length &&
              ids.length <= Reach.MAX_CHAIN
                ? ids
                : "unreadable",
          }
        : null;
    }
    case "account/standing":
      return isInt(v.accountId) && isInt(v.version) && v.version >= 0
        ? {
            ...base,
            type: v.type,
            accountId: v.accountId,
            version: v.version,
            ...standingOf(v),
          }
        : null;
    case "repo/created":
      return isInt(v.repoId) &&
        isStr(v.name) &&
        isInt(v.ownerId) &&
        isVisibility(v.visibility)
        ? {
            ...base,
            type: v.type,
            repoId: v.repoId,
            name: v.name,
            ownerId: v.ownerId,
            visibility: v.visibility,
            createdAt: isInt(v.createdAt) ? v.createdAt : undefined,
            restored: v.restored === true ? true : undefined,
          }
        : null;
    case "repo/made":
      return isInt(v.repoId) &&
        isIds(v.makers) &&
        v.makers.length <= 1 + Reach.MAX_CHAIN
        ? {
            ...base,
            type: v.type,
            repoId: v.repoId,
            makers: v.makers,
            cause: Audit.parseCause(v.cause),
          }
        : null;
    case "repo/renamed":
      return isInt(v.repoId) && isStr(v.name)
        ? { ...base, type: v.type, repoId: v.repoId, name: v.name }
        : null;
    case "repo/visibility":
      return isInt(v.repoId) && isVisibility(v.visibility)
        ? {
            ...base,
            type: v.type,
            repoId: v.repoId,
            visibility: v.visibility,
          }
        : null;
    case "repo/facts":
      return isInt(v.repoId) &&
        (v.description === null || isStr(v.description)) &&
        Array.isArray(v.topics) &&
        v.topics.every(isStr) &&
        (v.defaultBranch === null || isStr(v.defaultBranch)) &&
        isIntOrNull(v.parentId) &&
        isInt(v.updatedAt) &&
        isIntOrNull(v.pushedAt) &&
        isStored(v.stored) &&
        isLastPush(v.lastPush) &&
        isInt(v.refs) &&
        isInt(v.openPulls) &&
        typeof v.archived === "boolean" &&
        typeof v.publicStatuses === "boolean" &&
        typeof v.hasWiki === "boolean" &&
        typeof v.hasIssues === "boolean" &&
        typeof v.isTemplate === "boolean"
        ? {
            ...base,
            type: v.type,
            repoId: v.repoId,
            description: v.description,
            defaultBranch: v.defaultBranch,
            parentId: v.parentId,
            updatedAt: v.updatedAt,
            pushedAt: v.pushedAt,
            lastPush: v.lastPush,
            refs: v.refs,
            openPulls: v.openPulls,
            stored: v.stored,
            archived: v.archived,
            topics: v.topics,
            publicStatuses: v.publicStatuses,
            hasWiki: v.hasWiki,
            hasIssues: v.hasIssues,
            isTemplate: v.isTemplate,
          }
        : null;
    case "repo/checks": {
      const checks = checksOf(v.checks);
      return isInt(v.repoId) && checks !== null
        ? { ...base, type: v.type, repoId: v.repoId, checks }
        : null;
    }
    case "repo/saved-names": {
      const names = savedNamesOf(v.names);
      return isInt(v.repoId) &&
        names !== null &&
        Array.isArray(v.missing) &&
        v.missing.every(SavedNames.isKind)
        ? { ...base, type: v.type, repoId: v.repoId, names, missing: v.missing }
        : null;
    }
    case "repo/label": {
      const label = labelOf(v.label);
      return isInt(v.repoId) && label !== null
        ? { ...base, type: v.type, repoId: v.repoId, label }
        : null;
    }
    case "repo/milestone": {
      const milestone = milestoneOf(v.milestone);
      return isInt(v.repoId) && milestone !== null
        ? { ...base, type: v.type, repoId: v.repoId, milestone }
        : null;
    }
    case "repo/removed":
      return isInt(v.repoId)
        ? {
            ...base,
            type: v.type,
            repoId: v.repoId,
            why:
              v.why === "repository-transferred" ? v.why : "repository-purged",
            cause: Audit.parseCause(v.cause),
          }
        : null;
    case "repo/deleted":
    case "repo/titles-cleared":
    case "repo/tags-replaced":
      return isInt(v.repoId)
        ? { ...base, type: v.type, repoId: v.repoId }
        : null;
    case "repo/hooks":
      return isInt(v.repoId) &&
        isInt(v.eventSeq) &&
        Array.isArray(v.events) &&
        v.events.length <= MAX_TOLD &&
        v.events.every(isTold)
        ? {
            ...base,
            type: v.type,
            repoId: v.repoId,
            eventSeq: v.eventSeq,
            events: v.events,
          }
        : null;
    case "feed/event": {
      const subject = parseSubject(v.subject);
      return isInt(v.repoId) &&
        isIntOrNull(v.actorId) &&
        isIntOrNull(v.actorHome) &&
        isStr(v.kind) &&
        isObject(v.payload) &&
        isIds(v.involved) &&
        subject !== null
        ? {
            ...base,
            type: v.type,
            repoId: v.repoId,
            actorId: v.actorId,
            actorHome: v.actorHome,
            kind: v.kind,
            payload: v.payload,
            involved: v.involved,
            subject,
            title: isStr(v.title) ? v.title : null,
          }
        : null;
    }
    case "feed/reworded": {
      const subject = parseSubject(v.subject);
      const excerpt = excerptIn(v.excerpt);
      return isInt(v.repoId) &&
        isInt(v.authorId) &&
        isIntOrNull(v.authorHome) &&
        subject !== null &&
        excerpt !== null
        ? {
            ...base,
            type: v.type,
            repoId: v.repoId,
            subject,
            authorId: v.authorId,
            authorHome: v.authorHome,
            excerpt,
          }
        : null;
    }
    case "review/upsert": {
      const entry = parseReview(v.entry);
      const added = addedOf(v.added);
      const text = reviewTextOf(v.text);
      if (entry === null || added === null || text === null) return null;
      // Offers that don't read are left out: the entry is what matters, and is never refused for them.
      const offers = offersIn(v.offers);
      const did = didIn(v.did);
      return {
        ...base,
        type: v.type,
        entry,
        added,
        text,
        ...(offers === undefined ? {} : { offers }),
        ...(did === undefined ? {} : { did }),
      };
    }
    case "review/people":
      return isInt(v.repoId) &&
        isInt(v.number) &&
        isIds(v.mentioned) &&
        v.mentioned.length <= Ingest.MAX_PEOPLE &&
        isIds(v.commenters) &&
        v.commenters.length <= Ingest.MAX_PEOPLE
        ? {
            ...base,
            type: v.type,
            repoId: v.repoId,
            number: v.number,
            mentioned: v.mentioned,
            commenters: v.commenters,
          }
        : null;
    case "review/blocks": {
      const issues = blocksOf(v.issues);
      return isInt(v.repoId) && issues !== null
        ? { ...base, type: v.type, repoId: v.repoId, issues }
        : null;
    }
    case "review/removed":
      return isInt(v.repoId) && isInt(v.number)
        ? {
            ...base,
            type: v.type,
            repoId: v.repoId,
            number: v.number,
            purged: v.purged === true,
          }
        : null;
    case "wiki/page":
      // Bounded here too, as review/upsert's text.
      return isInt(v.repoId) &&
        isStr(v.path) &&
        isStr(v.title) &&
        isStr(v.text) &&
        (v.updatedAt === null || isInt(v.updatedAt)) &&
        (v.updatedBy === null || isInt(v.updatedBy))
        ? {
            ...base,
            type: v.type,
            repoId: v.repoId,
            path: v.path,
            title: v.title,
            text: v.text.slice(0, WIKI_PAGE_TEXT),
            updatedAt: v.updatedAt,
            updatedBy: v.updatedBy,
          }
        : null;
    case "wiki/page-removed":
      return isInt(v.repoId) && isStr(v.path)
        ? { ...base, type: v.type, repoId: v.repoId, path: v.path }
        : null;
    default:
      return null;
  }
}

/** The body's stream and each event's seq and payload (null: not one this version applies). */
interface ParsedBatch {
  readonly stream: StreamRef;
  readonly events: readonly {
    readonly seq: number;
    readonly event: StreamEvent | null;
    /** As it arrived, kept when it's rejected. */
    readonly raw: unknown;
  }[];
  /** A grant from past the batch's end (Ingest.DeliverBody `ahead`). */
  readonly ahead: ParsedBatch["events"][number] | null;
}

function parseDeliver(body: unknown): ParsedBatch {
  const contract = (message: string): never => {
    throw new HttpError({ status: 400, type: "contract", message });
  };
  if (!isObject(body)) return contract("Body is not an object");
  const stream = parseStream(body.stream);
  if (stream === null) return contract("stream must be {kind, id}");
  if (!Array.isArray(body.events)) return contract("events must be a list");
  if (body.events.length > MAX_DELIVER_EVENTS)
    throw new HttpError({
      status: 413,
      type: "too-many-events",
      message: "At most " + String(MAX_DELIVER_EVENTS) + " events a batch",
    });
  const read = (e: unknown): ParsedBatch["events"][number] => {
    const seq =
      isObject(e) && isInt(e.seq) ? e.seq : contract("Every event needs a seq");
    return { seq, event: parseEvent(e), raw: e };
  };
  const events = body.events.map(read);
  // Increasing, with gaps: a Repo numbers its items by its log (replication-ops.ts SLOTS).
  for (let i = 1; i < events.length; i++)
    if ((events[i]?.seq ?? 0) <= (events[i - 1]?.seq ?? 0))
      contract("Events must be in increasing seq order");
  return {
    stream,
    events,
    ahead: body.ahead === undefined ? null : read(body.ahead),
  };
}

// ---- applying ----

/** An agent's listing row goes, and what it had spent that wasn't added up yet is, in the same transaction. */
function unlist(context: Tenant.Context, accountId: number): void {
  const waiting = ListingSql.remove(context.sql, accountId);
  AskedForOps.unlisted(context, accountId);
  if (waiting !== undefined) SpendOps.addUp(context.sql, [waiting], Date.now());
}

/** Apply one event that belongs to `stream`; false when this Tenant can't (it's then refused). */
function applyEvent(
  context: Tenant.Context,
  stream: StreamRef,
  e: StreamEvent,
): boolean {
  const sql = context.sql;
  switch (e.type) {
    case "account/created":
    case "account/renamed":
    case "account/profile":
    case "account/deleted":
    case "account/deletion":
    case "account/plan":
    case "account/caps":
    case "account/revoked":
    case "account/retired":
    case "account/standing":
    case "account/chain":
    case "account/run":
    case "account/answered":
    case "account/spend":
    case "account/model":
    case "account/goal":
    case "account/machine":
      if (stream.kind !== "account" || stream.id !== e.accountId) return false;
      break;
    case "repo/created":
    case "repo/made":
    case "repo/renamed":
    case "repo/visibility":
    case "repo/facts":
    case "repo/checks":
    case "repo/saved-names":
    case "repo/label":
    case "repo/milestone":
    case "repo/deleted":
    case "repo/removed":
    case "repo/titles-cleared":
    case "repo/tags-replaced":
    case "repo/hooks":
    case "feed/event":
    case "feed/reworded":
    case "review/people":
    case "review/blocks":
    case "review/removed":
    case "wiki/page":
    case "wiki/page-removed":
      if (stream.kind !== "repo" || stream.id !== e.repoId) return false;
      break;
    case "review/upsert":
      if (stream.kind !== "repo" || stream.id !== e.entry.repoId) return false;
      break;
  }
  const owner = context.entity.tenantId;
  switch (e.type) {
    case "account/created":
      DirectorySql.putAccount(sql, {
        accountId: e.accountId,
        login: e.login,
        kind: e.kind,
        name: e.name,
        ownerId: e.ownerId,
      });
      // The owner's listing: one row for each agent this Tenant is home to.
      if (e.kind === "Bot" && e.ownerId === owner)
        ListingSql.insert(sql, owner, {
          accountId: e.accountId,
          login: e.login,
          name: e.name,
          at: e.createdAt ?? e.at,
        });
      if (e.accountId === owner)
        MachineTimeActor.followPlan(context, Date.now());
      return true;
    case "account/renamed":
      DirectorySql.renameAccount(sql, e.accountId, e.login);
      ListingSql.setNames(sql, e.accountId, { login: e.login });
      // Its limits' refusals and warnings name the payer, and link its plan page.
      if (e.accountId === owner)
        MachineTimeActor.followPlan(context, Date.now());
      return true;
    case "account/profile":
      DirectorySql.setAccountName(sql, e.accountId, e.name);
      ListingSql.setNames(sql, e.accountId, { name: e.name });
      return true;
    case "account/run": {
      const run: Listing.Run = {
        state: e.state,
        since: e.since,
        session: e.session,
        resting: e.state === "running" ? e.resting : null,
        rests: e.rests,
        cause: e.cause,
        last: e.state === "none" ? e.last : null,
        ...(e.state === "none" && e.unbegun === true ? { unbegun: true } : {}),
      };
      if (e.asks !== null && e.asksAt !== null)
        WaitingActor.askedOne(sql, e.accountId, e.asks, e.asksAt);
      const changed = ListingSql.setRun(
        sql,
        e.accountId,
        run,
        e.goal,
        {
          account: e.asks,
          at: e.asksAt,
          on: e.asksOn,
          repoId: e.asksRepo,
          thing: e.asksThing,
          machine: e.asksMachine,
          machineName: e.asksMachineName,
          lasts: e.asksLasts === true,
          words: e.asksWords ?? null,
        },
        e.answered === null || e.answeredAt === null
          ? null
          : { account: e.answered, at: e.answeredAt },
        e.stopped,
        e.offline,
        e.trying ?? null,
        e.window ?? null,
        e.at,
      );
      // The timeline's history of its runs: each change once (timeline_run).
      if (changed) TimelineSql.insertRun(sql, e.accountId, run, e.at);
      return true;
    }
    case "account/spend":
      switch (
        ListingSql.setSpend(
          sql,
          e.accountId,
          {
            spent: e.spent,
            budget: e.budget,
            allotted: e.allotted,
            exhaustedAt: e.exhaustedAt,
            own: e.own,
            ownSince: e.ownSince,
            usedAt: e.usedAt,
            on: e.on,
          },
          e.at,
        )
      ) {
        case "grew":
          SpendOps.heard(context, Date.now());
          break;
        case "unlisted":
          SpendOps.toldAfter(context, e.accountId, e.on, Date.now());
          break;
        case "same":
          break;
      }
      return true;
    case "account/answered":
      LimitLiftedActor.hear(sql, e, Date.now());
      return true;
    case "account/model":
      ListingSql.setChoice(
        sql,
        e.accountId,
        {
          model: e.model,
          effort: e.effort,
          modelsAllowed: e.modelsAllowed,
          effortMax: e.effortMax,
        },
        e.at,
      );
      return true;
    case "account/goal": {
      const goal: Listing.Goal = {
        state: e.state,
        sentence: e.sentence,
        setBy: e.setBy,
        setAt: e.setAt,
        claim: e.claim,
        lastCall: e.lastCall,
        version: e.version,
        ...(e.unreadIn === undefined ? {} : { unreadIn: e.unreadIn }),
      };
      ListingSql.setGoal(sql, e.accountId, goal, e.at);
      AskedForOps.told(context, e.accountId, goal, e.words);
      return true;
    }
    case "account/machine":
      ListingSql.setMachine(sql, e.accountId, e.machine, e.at);
      return true;
    case "account/deleted":
      AgentTimeOps.leaving(sql, e.accountId, Date.now());
      unlist(context, e.accountId);
      AskedForOps.deleted(context, e.accountId);
      RetiredSql.remove(sql, e.accountId);
      DirectorySql.removeAccount(sql, e.accountId);
      ReachSql.deleteAgentKeys(sql, e.accountId);
      WaitingActor.askerGone(sql, e.accountId, true);
      // The audit log keeps the id, and no longer says whose it was.
      AuditSql.removeNames(
        sql,
        "account",
        e.accountId,
        "account-deleted",
        Date.now(),
      );
      MadeOps.gone(context, e.accountId);
      return true;
    case "account/plan":
      // The payer's limits: only this Tenant's own account pays here.
      if (e.accountId !== context.entity.tenantId) return false;
      MachineTimeActor.assignPlan(context, e.assigned, Date.now());
      return true;
    case "account/deletion":
      // Only an organization's own Tenant holds its mark. Everyone's role goes with it, or comes back,
      // so the epoch moves and the repositories that hold an answer forget it.
      if (e.accountId !== context.entity.tenantId) return false;
      if (
        TenantSql.setDeletion(sql, e.deletion) &&
        context.entity.kind === "Organization"
      ) {
        ReachAskersOps.changed(context);
        context.entity = TenantSql.select(sql) ?? context.entity;
        ViewsOps.deletionChanged(context, Date.now());
        // Other people's private forks of its private repositories go with it, or come back.
        OrgStandsActor.queue(sql, {
          org: e.accountId,
          at: e.deletion?.at ?? e.at,
          deletion:
            e.deletion === null
              ? null
              : { by: e.deletion.by, until: e.deletion.until },
        });
      }
      return true;
    case "account/caps":
      // Only this Tenant's own account owns its repositories here.
      if (e.accountId !== context.entity.tenantId) return false;
      UsageOps.setRepositoryCap(sql, e.repositories);
      return true;
    case "account/revoked":
      ReachOps.revoked(context, e.accountId);
      ListingSql.setRevoked(sql, e.accountId, e.at);
      return true;
    case "account/retired":
      AgentTimeOps.leaving(sql, e.accountId, Date.now());
      unlist(context, e.accountId);
      // For good: the lists of agents at work leave it out. Its place among members and teams and its
      // roles go once it has ended (retiredLeaves).
      DirectorySql.retireAccount(sql, e.accountId, e.at, e.by ?? null);
      // What it last said stays in its team's list, marked retired.
      RetiredSql.place(sql, e.accountId);
      // It stays retired: no key reaches it again, so it holds nobody above it to the rule on replacing
      // tokens. A revoked agent can be restored, and keeps its rows.
      ReachSql.deleteAgentKeys(sql, e.accountId);
      ReachOps.retired(context, e.accountId, Date.now());
      WaitingActor.askedGone(sql, e.accountId, e.by ?? null);
      // For good, though its session may take a while to stop, and its standing says it has ended only then.
      WaitingActor.askerGone(sql, e.accountId, true);
      // Revoked before: it's over already.
      retiredLeaves(context, e.accountId, e.at);
      return true;
    case "account/chain": {
      const was = AccessSetSql.selectLineage(sql, e.accountId);
      // An unreadable chain is kept as none: only the agent and the home's owners read its pages.
      DirectorySql.setChain(
        sql,
        e.accountId,
        e.chain === "unreadable" ? null : e.chain,
        e.at,
        !TimelineSql.spokeBefore(sql, e.accountId, e.at),
      );
      if (e.chain !== "unreadable") {
        ListingSql.setChain(sql, owner, e.accountId, e.chain);
        NeedsOps.chained(context, e.accountId, e.chain);
      }
      AskedForOps.chained(context, e.accountId);
      MadeOps.chained(
        context,
        e.accountId,
        e.chain === "unreadable" ? null : e.chain,
      );
      AccessSetOps.moved(context, e.accountId, was, Date.now());
      return e.chain !== "unreadable";
    }
    case "account/standing": {
      const now = Date.now();
      if (
        !ReachOps.putStanding(context, e.accountId, e, now) &&
        e.seq > IngestSql.selectStream(sql, stream).ackedSeq
      )
        ReachOps.overtaken(context, e.accountId, e, now);
      ListingSql.setStop(
        sql,
        e.accountId,
        e.stopped === null
          ? null
          : {
              at: e.stopped.at,
              by: e.stopped.by,
              why: e.stopped.why ?? "",
              top: e.stopped.top ?? undefined,
            },
        e.at,
      );
      if (e.given !== null)
        AccessSetOps.madeWith(context, e.accountId, e.given, now);
      if (e.state === "denied") {
        // Logged as refused, saying what it does to the agent: only this log says why it's refused everything.
        console.error(
          "tenant t" +
            String(context.entity.tenantId) +
            ": agent " +
            String(e.accountId) +
            "'s standing at version " +
            String(e.version) +
            " is unreadable, so the agent is refused (no-grant) until auth says it again",
        );
        return false;
      }
      // Revoked or retired, and back on a restore.
      const revokedAt = e.state === "ended" ? e.at : null;
      DirectorySql.setRevoked(sql, e.accountId, revokedAt);
      ListingSql.setRevoked(sql, e.accountId, revokedAt);
      retiredLeaves(context, e.accountId, e.at);
      return true;
    }
    case "repo/created": {
      // A recovery says it of a repository that was never gone too, whose agents never stopped.
      const isBack =
        e.restored === true &&
        DirectorySql.selectRepo(sql, e.repoId) === undefined;
      DirectorySql.putRepo(sql, {
        repoId: e.repoId,
        name: e.name,
        ownerId: e.ownerId,
        visibility: e.visibility,
        createdAt: e.createdAt ?? e.at,
      });
      if (isBack) RepoStandsActor.queue(sql, e.repoId, false, e.at);
      return true;
    }
    case "repo/made":
      ReachOps.made(context, e.repoId, e.makers, e.cause, Date.now());
      return true;
    case "repo/renamed":
      DirectorySql.renameRepo(sql, e.repoId, e.name);
      return true;
    case "repo/visibility":
      DirectorySql.setVisibility(sql, e.repoId, e.visibility);
      TenantSql.bumpEpoch(sql);
      // Each direct grantee's home lists the grant by whether it's public: tell them again.
      ViewsOps.visibilityChanged(context, e.repoId, Date.now());
      // Made private while its organization says no to writers' own agents: those brought go (githost#648).
      ReachOps.broughtVisibility(context, e.visibility, Date.now());
      return true;
    case "repo/facts":
      // A repository not listed here (deleted, in its window) takes none: its restore sends them.
      if (
        DirectorySql.setFacts(sql, {
          repoId: e.repoId,
          description: e.description,
          topics: JSON.stringify(e.topics),
          defaultBranch: e.defaultBranch,
          parentId: e.parentId,
          updatedAt: e.updatedAt,
          pushedAt: e.pushedAt ?? 0,
          lastPushRef: e.lastPush?.ref ?? null,
          lastPushId: e.lastPush?.accountId ?? null,
          refs: e.refs,
          openPulls: e.openPulls,
          archived: e.archived,
          publicStatuses: e.publicStatuses,
          hasWiki: e.hasWiki,
          hasIssues: e.hasIssues,
          isTemplate: e.isTemplate,
        }) !== undefined
      )
        UsageActor.enqueueCrossing(
          sql,
          UsageOps.told(sql, e.repoId, e.stored),
          Date.now(),
        );
      return true;
    case "repo/checks":
      // As with facts: a repository not listed here takes none, and its restore sends them.
      DirectorySql.setChecks(sql, e.repoId, e.checks);
      return true;
    case "repo/saved-names":
      // As with facts: one not listed here takes none, and its restore sends them.
      if (DirectorySql.selectRepo(sql, e.repoId) !== undefined)
        NamesKeptSql.put(sql, e.repoId, e);
      return true;
    case "repo/label":
      ReviewsSql.putLabel(sql, e.repoId, e.label);
      return true;
    case "repo/milestone":
      ReviewsSql.putMilestone(sql, e.repoId, e.milestone);
      return true;
    case "repo/deleted":
      // Only the listing row: what a restore needs stays (ingest.ts RepoDeletedEvent).
      // Its name is read before its row goes.
      RepoStandsActor.queue(sql, e.repoId, true, e.at);
      DirectorySql.unlistRepo(sql, e.repoId);
      ReachSql.setMadeDeleted(sql, e.repoId);
      TenantSql.bumpEpoch(sql);
      return true;
    case "repo/removed":
      AuditActs.following(
        context,
        Date.now(),
        e.why,
        () =>
          ViewsOps.repoGone(context, e.repoId, Date.now(), () =>
            DirectorySql.removeRepo(sql, e.repoId),
          ),
        e.cause,
      );
      // Its last facts may have come after the settle that took it off this payer.
      UsageActor.enqueueCrossing(
        sql,
        UsageOps.forget(sql, e.repoId),
        Date.now(),
      );
      // Before the rows go, while they say how far the feed got: agents' activity keeps its rows about a repository
      // that left, and no word of a commit removed there later reaches this account.
      FeedTitles.cleared(context, e.repoId);
      FeedSql.removeRepoEvents(sql, e.repoId);
      NeedsOps.leaving(context, e.repoId);
      ReviewsSql.removeRepoReviews(sql, e.repoId);
      AskedForSql.retitle(sql, e.repoId, null);
      ReviewsActor.removed(sql);
      WikiTextSql.removeRepoPages(sql, e.repoId);
      // One that moved keeps them: an agent's activity here still has rows about its deleted issues.
      if (e.why === "repository-purged")
        DeletedIssuesSql.removeRepo(sql, e.repoId);
      WaitingOps.closed(context, e.repoId, null);
      TenantSql.bumpEpoch(sql);
      // Its team grants went: the rows they gave go too, from the queue.
      TeamRanksOps.queueIfDue(context, Date.now());
      return true;
    case "repo/titles-cleared":
      FeedTitles.cleared(context, e.repoId);
      return true;
    case "repo/tags-replaced":
      FeedSql.markReplaced(
        sql,
        e.repoId,
        FeedSql.ALL_TAGS,
        FeedSql.selectHead(sql).seq,
      );
      // The feed's head doesn't move, so a page read before this mustn't answer for one after it.
      TenantSql.bumpEpoch(sql);
      return true;
    case "repo/hooks":
      OrgHooksActor.told(context, e);
      return true;
    case "feed/event": {
      const seq = FeedSql.insertEvent(sql, e);
      const { ref } = e.payload;
      if (
        e.kind === "refs.pushed" &&
        typeof ref === "string" &&
        e.payload["old"] !== ZERO_OID &&
        // As the repository keeps a tip (RefsSql.keeps): `forced` unknown counts as forced.
        (e.payload["forced"] !== false || e.payload["new"] === ZERO_OID)
      )
        FeedSql.markReplaced(sql, e.repoId, ref, seq);
      WaitingOps.wrote(context, e);
      // An issue closed as done is something done (githost#218), in this same transaction.
      OutcomesOps.applied(context, e);
      const now = Date.now();
      RetentionOps.written(context, now);
      // An agent's act: its home keeps a copy for its activity, wherever it acted.
      if (e.actorId !== null && e.actorHome !== null && isAgentId(e.actorId))
        ViewsOps.acted(
          context,
          e.actorHome,
          e.actorId,
          {
            seq,
            at: e.at,
            repoId: e.repoId,
            actorId: e.actorId,
            kind: e.kind,
            payload: e.payload,
            subject: e.subject,
            title: e.title,
          },
          now,
        );
      return true;
    }
    case "feed/reworded":
      FeedSql.reword(sql, e.repoId, e.subject, e.excerpt);
      if (e.authorHome !== null && isAgentId(e.authorId))
        ViewsOps.reworded(
          context,
          e.authorHome,
          {
            accountId: e.authorId,
            repoId: e.repoId,
            subject: e.subject,
            excerpt: e.excerpt,
          },
          Date.now(),
        );
      return true;
    case "review/upsert":
      NeedsOps.changing(context, e.entry.repoId, e.entry.number, () => {
        ReviewsSql.upsertReview(sql, e.entry, e.text, e.at);
      });
      AskedForSql.retitle(sql, e.entry.repoId, e.entry.number);
      ReviewsSql.addedPeople(sql, e.entry.repoId, e.entry.number, e.added);
      DeletedIssuesOps.changed(context, e.entry, "restored");
      if (e.entry.state !== "open")
        WaitingOps.closed(context, e.entry.repoId, e.entry.number);
      // In the entry's own savepoint: were this to throw, as a CHECK on `offers` could, the entry would go too.
      if (e.offers !== undefined)
        OutcomesOps.offered(context, e.entry, e.offers);
      if (e.did !== undefined)
        OutcomesSql.did(sql, e.entry.repoId, e.entry.number, e.did);
      RetentionOps.written(context, Date.now());
      return true;
    case "review/people":
      ReviewsSql.keptPeople(sql, e.repoId, e.number, e.mentioned, e.commenters);
      return true;
    case "review/blocks":
      ReviewsSql.putBlocks(sql, e.repoId, e.issues);
      return true;
    case "review/removed":
      NeedsOps.changing(context, e.repoId, e.number, () => {
        ReviewsSql.removeReview(sql, e.repoId, e.number);
      });
      AskedForSql.retitle(sql, e.repoId, e.number);
      ReviewsActor.removed(sql);
      WaitingOps.closed(context, e.repoId, e.number);
      DeletedIssuesOps.changed(context, e, e.purged ? "purged" : "deleted");
      return true;
    case "wiki/page":
      WikiTextSql.upsertPage(sql, e);
      FactsOps.wikiPageChanged(context, e.repoId, e.path, Date.now());
      return true;
    case "wiki/page-removed":
      WikiTextSql.removePage(sql, e.repoId, e.path);
      FactsOps.wikiPageChanged(context, e.repoId, e.path, Date.now());
      return true;
  }
}

/** How applying one event went: applied, or why not and, when it threw, what it threw. */
type Applied =
  | { readonly applied: true }
  | {
      readonly applied: false;
      readonly why: string;
      readonly thrown?: unknown;
    };

/**
 * Apply one event in a savepoint of its own (nested transactions are savepoints). One that throws
 * (a CHECK its row breaks, a bug) is rolled back alone, so the events behind it can go on. Thrown out
 * of the batch, one such event stalled its whole stream, an agent's standing with it, until
 * someone found it (githost/lead's, 2026-12-17: a session's `remote-control` moment a CHECK refused
 * held its stream half an hour).
 */
function applied(context: Tenant.Context, apply: () => boolean): Applied {
  try {
    return context.storage.transactionSync(apply)
      ? { applied: true }
      : { applied: false, why: "not for this Tenant" };
  } catch (error) {
    return { applied: false, why: errorText(error), thrown: error };
  }
}

/**
 * The events that narrow someone's authority, and what one that throws does instead of being
 * refused and acked past, which would leave the old, wider authority standing, silently:
 * - `deny`: an agent's standing, revoke, retire or delete. The agent is denied here (every Domain refuses it
 *   no-grant) until a standing applies again: its next one, or this
 *   event replayed. Only an agent has a standing here; a person's event stalls.
 * - `stall`: the batch fails and its sender retries it, as every throw did before: a repository cap
 *   an administrator lowered, an agent's chain
 *   (who reads and steers it), a repository made private, deleted or removed. Loud, and nothing
 *   narrower to fall back to here.
 */
const AUTHORITY: Readonly<
  Partial<Record<StreamEvent["type"], "deny" | "stall">>
> = {
  "account/standing": "deny",
  "account/revoked": "deny",
  "account/retired": "deny",
  "account/deleted": "deny",
  "account/deletion": "stall",
  "account/caps": "stall",
  "account/chain": "stall",
  "repo/visibility": "stall",
  "repo/deleted": "stall",
  "repo/removed": "stall",
};

/**
 * Every event type parseEvent knows (its switch's cases). Used only to classify an unreadable event
 * by the type in its raw body: a known type that isn't in AUTHORITY can't narrow anyone's authority,
 * so it's refused and the stream carries on; an unknown type might be a newer authority event, so it
 * stalls. If a type is added to parseEvent and not here, its malformed instances stall rather than
 * being refused — the safe direction, not a silent ack-past.
 */
const KNOWN_TYPES: ReadonlySet<string> = new Set<StreamEvent["type"]>([
  "account/created",
  "account/renamed",
  "account/profile",
  "account/plan",
  "account/caps",
  "account/chain",
  "account/standing",
  "account/revoked",
  "account/retired",
  "account/deleted",
  "account/deletion",
  "account/run",
  "account/answered",
  "account/spend",
  "account/model",
  "account/goal",
  "account/machine",
  "repo/created",
  "repo/made",
  "repo/renamed",
  "repo/visibility",
  "repo/facts",
  "repo/checks",
  "repo/saved-names",
  "repo/label",
  "repo/milestone",
  "repo/tags-replaced",
  "repo/titles-cleared",
  "repo/deleted",
  "repo/removed",
  "repo/hooks",
  "feed/event",
  "feed/reworded",
  "review/upsert",
  "review/people",
  "review/blocks",
  "review/removed",
  "wiki/page",
  "wiki/page-removed",
]);

/**
 * A refused event as it's kept: a push without its title, since clearing titles doesn't reach what's kept here, and a
 * repository's keys and secrets without their names, which only its owners may read.
 */
function asKept(raw: unknown): unknown {
  if (!isObject(raw)) return raw;
  if (raw["type"] === "feed/event" && raw["kind"] === "refs.pushed")
    return { ...raw, title: null };
  return raw["type"] === "repo/saved-names" ? { ...raw, names: null } : raw;
}

/** The event type in a raw body, if it carries one as a string. */
function rawEventType(raw: unknown): string | undefined {
  return isObject(raw) && isStr(raw.type) ? raw.type : undefined;
}

/** How AUTHORITY ranks a raw type (undefined: not an authority type, or no type). */
function rawAuthority(type: string | undefined): "deny" | "stall" | undefined {
  return type === undefined
    ? undefined
    : AUTHORITY[type as StreamEvent["type"]];
}

/** The account id in a raw body, if it carries one as an integer (an agent's standing, revoke, retire, delete). */
function rawAccountId(raw: unknown): number | undefined {
  return isObject(raw) && isInt(raw.accountId) ? raw.accountId : undefined;
}

/**
 * Deny an agent here: its row keeps its version and it's refused (no-grant), and the repositories that hold
 * an answer about it forget it. A standing at that version or newer replaces it. False when it has none
 * here, so it's refused already. `early`: for an event heard before its turn.
 */
function deny(
  context: Tenant.Context,
  accountId: number,
  early = false,
): boolean {
  const held = ReachSql.selectStanding(context.sql, accountId);
  if (held === undefined) return false;
  ReachSql.putStanding(context.sql, accountId, {
    ...held,
    state: "denied",
    early: early || held.early,
  });
  ReachAskersOps.changed(context);
  return true;
}

/**
 * An authority event that threw: deny its agent and say so, or throw it on, stalling the batch.
 * Whichever it is, the old, wider authority doesn't stand.
 */
function failClosed(
  context: Tenant.Context,
  event: StreamEvent,
  thrown: unknown,
): string {
  const how = AUTHORITY[event.type];
  if (
    how === "deny" &&
    "accountId" in event &&
    isAgentId(event.accountId) &&
    applied(context, () => {
      deny(context, event.accountId);
      return true;
    }).applied
  )
    return "agent " + String(event.accountId) + " denied until it applies";
  throw thrown;
}

/**
 * `POST /replication/deliver`: apply the batch in one transaction. Events at or before the last
 * ack are acked again (a resend). Seqs increase with gaps; the sender keeps what isn't acked and
 * sends it in order, so a gap is never a loss.
 */
function deliver(context: Tenant.Context, body: unknown): DeliverAnswer {
  const batch = parseDeliver(body);
  countItems(batch.events.length);
  try {
    return context.storage.transactionSync(() => {
      const done = applyBatch(context, batch);
      // A repository deleted or made public is no audited act of this Tenant's.
      OrgCodespacesActor.queueLook(context.sql);
      return done;
    });
  } catch (error) {
    // The whole batch failed: its sender retries it, so say here what it met, in words a log keeps.
    console.error(
      failureLine(
        "stream: delivery failed at tenant t" +
          String(context.entity.tenantId) +
          " from " +
          batch.stream.kind +
          " " +
          String(batch.stream.id),
        error,
      ),
    );
    // Nothing of it stands, but what it takes away mustn't wait for whatever threw.
    if (!(error instanceof HttpError && error.status === 410))
      context.storage.transactionSync(() => {
        narrowAhead(context, batch, ackedOf(context, batch.stream));
      });
    throw error;
  }
}

/** The last event applied of `stream`, in the epoch it's sent under: none of a newer one. */
function ackedOf(context: Tenant.Context, stream: StreamRef): number {
  const here = IngestSql.selectStream(context.sql, stream);
  return (stream.epoch ?? 0) > here.epoch ? 0 : here.ackedSeq;
}

/**
 * What an agent's stream says of its authority past `applied`, the last event applied in order: where
 * the stream is stuck, or behind, an agent stopped, revoked, retired or given less since is held to
 * that now. Its newest standing applies as the narrower of itself and the one held, at its own version,
 * so nothing comes back early, and its turn, at the same version, does the rest. One that can't
 * be read, or an end with no standing after it, denies the agent until one applies. Call it in a
 * transaction. Nothing for a person or a repository, whose streams carry none.
 */
function narrowAhead(
  context: Tenant.Context,
  batch: ParsedBatch,
  applied: number,
): void {
  const { stream } = batch;
  if (stream.kind !== "account" || !isAgentId(stream.id)) return;
  const later = [
    ...batch.events,
    ...(batch.ahead === null ? [] : [batch.ahead]),
  ].filter(
    ({ seq, raw }) =>
      seq > applied &&
      rawAuthority(rawEventType(raw)) === "deny" &&
      (rawAccountId(raw) ?? stream.id) === stream.id,
  );
  const newest = later.reduce<(typeof later)[number] | undefined>(
    (a, b) => (a === undefined || b.seq > a.seq ? b : a),
    undefined,
  );
  if (newest === undefined) return;
  const { event } = newest;
  if (event?.type !== "account/standing") deny(context, stream.id, true);
  else ReachOps.narrowTo(context, stream.id, event, Date.now());
}

/**
 * The events that say what something is now, each replacing the one before on its stream: a name, a
 * profile, a plan, a cap, a chain, a visibility, a repository's facts. A refused one replayed after a
 * newer one applied would set it back (an old visibility or chain re-widening), so replay
 * refuses it. A standing carries its own version; the rest add (a moment, a feed event) or end.
 */
const STATES: ReadonlySet<StreamEvent["type"]> = new Set<StreamEvent["type"]>([
  "repo/saved-names",
  "account/renamed",
  "account/profile",
  "account/plan",
  "account/caps",
  "account/chain",
  "account/run",
  "account/spend",
  "account/model",
  "account/goal",
  "account/machine",
  "repo/renamed",
  "repo/visibility",
  "repo/facts",
  "repo/checks",
]);

/** Apply one readable event: undefined when it applied, else why it's refused (or it throws: AUTHORITY). */
function refusal(
  context: Tenant.Context,
  stream: StreamRef,
  event: StreamEvent,
  now: number,
): string | undefined {
  const done = applied(context, () => {
    if (!applyEvent(context, stream, event)) return false;
    // Only replay asks for the newest, and only against a refused event sent before it.
    if (
      STATES.has(event.type) &&
      IngestSql.anyRejectedBefore(context.sql, stream, event.seq)
    )
      IngestSql.setLatest(context.sql, stream, event.type, event.seq);
    // Search's facts follow what this changed (facts-ops.ts), from this Tenant's queue.
    if (stream.kind === "repo")
      FactsOps.changed(context, event.type, stream.id, now);
    else FactsOps.ownerChanged(context, event.type, stream.id, now);
    return true;
  });
  if (done.applied) return undefined;
  if (!("thrown" in done) || AUTHORITY[event.type] === undefined)
    return done.why;
  return done.why + "; " + failClosed(context, event, done.thrown);
}

function applyBatch(
  context: Tenant.Context,
  batch: ParsedBatch,
): DeliverAnswer {
  return context.storage.transactionSync((): DeliverAnswer => {
    const here = IngestSql.selectStream(context.sql, batch.stream);
    const epoch = batch.stream.epoch ?? 0;
    if (epoch < here.epoch)
      throw new HttpError({
        status: 410,
        type: "stream-superseded",
        message:
          "This stream's epoch " +
          String(epoch) +
          " is older than the " +
          String(here.epoch) +
          " held here",
      });
    // A newer epoch (a transfer) starts the stream over at seq 1.
    const acked = epoch > here.epoch ? 0 : here.ackedSeq;
    if (epoch === here.epoch && batch.stream.kind === "account")
      RecoveredOps.checkBehind(
        context,
        batch.stream,
        batch.ahead === null ? batch.events : [...batch.events, batch.ahead],
        acked,
      );
    if (epoch > here.epoch) {
      if (batch.stream.kind === "account")
        RecoveredOps.checkVersion(
          context,
          batch.stream,
          batch.events.map((e) => e.event),
        );
      IngestSql.clearLatest(context.sql, batch.stream);
      IngestSql.setAckedSeq(context.sql, batch.stream, 0);
      if (batch.stream.kind === "account")
        RecoveredOps.startedOver(
          context,
          batch.stream,
          batch.events.some((e) => rawEventType(e.raw) === "account/retired"),
        );
      // A repository tells all of itself again: an issue made after the moment it was recovered to
      // isn't there any more. One that moved here has none yet.
      else {
        // Refused before: applied later, one would set back what's told again now.
        IngestSql.clearRejected(context.sql, batch.stream);
        NeedsOps.leaving(context, batch.stream.id);
        ReviewsSql.removeRepoReviews(context.sql, batch.stream.id);
        AskedForSql.retitle(context.sql, batch.stream.id, null);
        ReviewsActor.removed(context.sql);
        // Its secrets are as they were at that moment, so what it told since may not be so.
        NamesKeptSql.untold(context.sql, batch.stream.id);
      }
    }
    const first = batch.events[0];
    if (first === undefined) return { acked, refused: [] };
    const refused: number[] = [];
    let last = acked;
    const now = Date.now();
    // Record an event this version won't apply as refused (kept for a site administrator and replay),
    // and ack past it.
    const reject = (at: number, body: unknown, note: string): void => {
      IngestSql.insertRejected(
        context.sql,
        batch.stream,
        at,
        now,
        asKept(body),
      );
      // What it told before may no longer be so.
      if (
        isObject(body) &&
        body["type"] === "repo/saved-names" &&
        batch.stream.kind === "repo"
      )
        NamesKeptSql.untold(context.sql, batch.stream.id);
      RetentionOps.written(context, now);
      console.error(
        "tenant t" +
          String(context.entity.tenantId) +
          ": refused " +
          batch.stream.kind +
          " " +
          String(batch.stream.id) +
          " seq " +
          String(at) +
          " (" +
          note +
          ")",
      );
      refused.push(at);
    };
    for (const { seq, event, raw } of batch.events) {
      if (seq <= acked) continue;
      if (event === null) {
        // Unreadable: classify by the type in its raw body, since parseEvent couldn't read it.
        const type = rawEventType(raw);
        const how = rawAuthority(type);
        if (how === undefined && type !== undefined && KNOWN_TYPES.has(type)) {
          // A known event that isn't an authority one (a malformed repo/facts, say) can't narrow
          // anyone's authority, so refuse it and carry on, as a readable refusal would. Nothing behind
          // it — which could be a revoke — waits on it.
          reject(seq, raw, type + ": unreadable");
          last = seq;
          continue;
        }
        if (how === "deny") {
          // An agent's standing, revoke, retire or delete we can't read, but whose agent id we still can:
          // deny that agent (its standing reads as none until one applies) and carry on, so the old wider
          // grant doesn't stand and nothing behind it waits.
          const accountId = rawAccountId(raw);
          if (
            accountId !== undefined &&
            isAgentId(accountId) &&
            applied(context, () => {
              deny(context, accountId);
              return true;
            }).applied
          ) {
            reject(
              seq,
              raw,
              (type ?? "account/?") + ": unreadable; agent denied",
            );
            last = seq;
            continue;
          }
        }
        // An authority event we can't read and can't deny, or a type this deploy doesn't know — which
        // could be a newer authority event. Stop here: the readable prefix is acked, this seq stays
        // unacked, its sender resends it, and a deploy that can read it carries the stream on. Never
        // acked past.
        console.error(
          "tenant t" +
            String(context.entity.tenantId) +
            ": stalled at " +
            batch.stream.kind +
            " " +
            String(batch.stream.id) +
            " seq " +
            String(seq) +
            " (unreadable " +
            (type ?? "no type") +
            "; not acked past)",
        );
        break;
      }
      const why = refusal(context, batch.stream, event, now);
      if (why !== undefined) reject(seq, raw, event.type + ": " + why);
      last = seq;
    }
    if (last > acked) IngestSql.setAckedSeq(context.sql, batch.stream, last);
    narrowAhead(context, batch, last);
    const entity = TenantSql.select(context.sql);
    if (entity !== undefined) context.entity = entity;
    return { acked: last, refused };
  });
}

// ---- refused events, applied again ----

/** The most refused events a page lists. */
const REFUSED_PAGE = 100;

/** A refused event on the wire: its stream, seq, type, when it was refused, and the event. */
function refusedShape(row: IngestSql.RejectedRow) {
  let event: unknown;
  try {
    event = JSON.parse(row.event);
  } catch {
    event = row.event;
  }
  const type = isObject(event) && isStr(event.type) ? event.type : null;
  return {
    stream: { kind: row.kind, id: row.id },
    seq: row.seq,
    type,
    refused_at: new Date(row.at).toISOString(),
    event,
  };
}

/**
 * `GET /ingest/refused?after=&limit=`: the events this Tenant refused and keeps, oldest first, each
 * whole. `after` is the page before's `next`.
 */
function refused(context: Tenant.Context, url: URL) {
  const asked = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
  const limit = isInt(asked)
    ? Math.min(REFUSED_PAGE, Math.max(1, asked))
    : REFUSED_PAGE;
  const after = cursorOf(url.searchParams.get("after"));
  const rows = IngestSql.selectRejected(context.sql, after, limit);
  const last = rows.at(-1);
  return {
    refused: rows.map(refusedShape),
    next:
      rows.length < limit || last === undefined
        ? null
        : [last.at, last.kind, last.id, last.seq].join(":"),
  };
}

function cursorOf(v: string | null) {
  if (v === null) return null;
  const [at, kind, id, seq] = v.split(":");
  const n = (x: string | undefined): number => Number.parseInt(x ?? "", 10);
  if (
    (kind !== "repo" && kind !== "account") ||
    !isInt(n(at)) ||
    !isInt(n(id)) ||
    !isInt(n(seq))
  )
    throw new HttpError({
      status: 400,
      type: "invalid",
      message: "after must be a page's next",
    });
  return { at: n(at), kind, id: n(id), seq: n(seq) };
}

/**
 * `POST /ingest/replay {stream: {kind, id}, seq}`: apply a refused event again, once a deploy has
 * fixed what refused it, as an event delivered now: what it narrows fails closed as on delivery
 * (AUTHORITY), and an agent denied for it applies its standing. Applied, it's forgotten; refused
 * again, it's kept, and the answer says why. 404 when no such event is kept.
 *
 * Applied after what its stream delivered since: a grant older than the agent's changes nothing (its
 * version), and a state event a newer one of its type has replaced is refused 409 superseded (STATES):
 * it stays kept, for whoever looks into it, and pruned with the rest.
 */
function replay(context: Tenant.Context, body: unknown) {
  const ask = isObject(body) ? body : {};
  const stream = parseStream(ask.stream);
  if (stream === null || !isInt(ask.seq))
    throw new HttpError({
      status: 400,
      type: "invalid",
      message: "body must be {stream: {kind, id}, seq}",
    });
  const seq = ask.seq;
  const row = IngestSql.selectOneRejected(context.sql, stream, seq);
  if (row === undefined)
    throw new HttpError({
      status: 404,
      type: "not-refused",
      message: "No such refused event is kept here",
    });
  const out = replayKept(context, stream, seq, row.event, Date.now());
  if (out.kind === "superseded")
    throw new HttpError({
      status: 409,
      type: "superseded",
      message:
        "seq " +
        String(out.newer) +
        " of this stream, a newer " +
        out.type +
        ", has applied since: replaying this one would set it back",
    });
  return out.kind === "applied"
    ? { applied: true, stream, seq }
    : { applied: false, stream, seq, why: out.why };
}

/** What replaying a kept event did: applied (and forgotten), kept with why, or left as superseded. */
type Replayed =
  | { readonly kind: "applied" }
  | { readonly kind: "kept"; readonly why: string }
  | {
      readonly kind: "superseded";
      readonly type: string;
      readonly newer: number;
    };

/**
 * A kept event (`raw`, as it arrived) applied again as delivered now, in the caller's transaction:
 * POST /ingest/replay's, and the replay a change of code runs (refused-replay-ops.ts). With `only`,
 * an event of any other type is left kept, untouched, for an administrator to replay by hand.
 */
function replayKept(
  context: Tenant.Context,
  stream: StreamRef,
  seq: number,
  raw: string,
  now: number,
  only?: ReadonlySet<StreamEvent["type"]>,
): Replayed {
  const event = parseEvent(JSON.parse(raw));
  if (event !== null && only !== undefined && !only.has(event.type))
    return { kind: "kept", why: "authority: replay by hand" };
  const epoch = IngestSql.selectStream(context.sql, stream).epoch;
  const newer =
    event !== null && STATES.has(event.type)
      ? IngestSql.selectLatest(context.sql, stream, event.type)
      : 0;
  if (event !== null && newer > event.seq)
    return { kind: "superseded", type: event.type, newer };
  const why =
    event === null
      ? "unreadable"
      : (() => {
          try {
            return refusal(context, { ...stream, epoch }, event, now);
          } catch (error) {
            // An authority event that can't apply and can't deny its agent: kept, and nothing changed.
            return errorText(error);
          }
        })();
  if (why === undefined) IngestSql.deleteRejected(context.sql, stream, seq);
  const entity = TenantSql.select(context.sql);
  if (entity !== undefined) context.entity = entity;
  return why === undefined ? { kind: "applied" } : { kind: "kept", why };
}

export { deliver, parseEvent, refused, replay, replayKept };
export type { Replayed };
