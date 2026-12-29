// The pulls aspect: pull requests, their heads over time, requested reviewers, reviews (pending
// ones too), review comments and threads. Its tables: pull_sequences, pulls, pull_revisions,
// pull_reviewers, reviews, review_comments, review_threads, pending_reviews, pending_comments,
// pull_sessions, pull_outgoing, pulls_versions (migrations/pulls). A pull's title, body, labels,
// state and conversation are its issue part (the issues aspect, same number); its auto-merge and
// queue entry are the merge aspect's.
import type { MergeLines } from "@githost/lib/merge-list";
import type * as Acts from "../acts/acts.ts";
import type * as Ci from "../ci/ci.ts";
import type * as Issues from "../issues/issues.ts";
import type * as Merge from "../merge/merge.ts";
import type * as MergeQueue from "../merge-queue/merge-queue.ts";
import type * as Repo from "../repo/repo.ts";
import { MAX_REVIEW_COMMENTS, MAX_TRACKING } from "./pulls-routes.ts";

type PullMergeMethod = "merge" | "squash" | "rebase";

/**
 * How a merged pull's commits reached its base: a merge's method, or `push`, when somebody pushed them
 * to the base and nobody merged it here (#536).
 */
type PullMergedMethod = PullMergeMethod | "push";

/** What applying suggestions made: the head's new commit, the comments applied, and the pull's revision. */
interface Applied {
  readonly sha: Repo.Oid;
  readonly applied: readonly number[];
  readonly revision: number;
}

/** The comments on a pull whose suggestions a commit holds. */
interface PullApplies {
  readonly number: number;
  readonly comments: readonly number[];
}

/** Those of a pull in `repoId`: the repository itself, or the one a fork's branch is proposed to. */
interface PullAppliesIn extends PullApplies {
  readonly repoId: number;
}

/**
 * Suggestions for a head in a fork: the commit to ask the fork for, as the same caller, and what will have
 * been applied, at which revision, once it's made.
 */
interface AppliedElsewhere extends Omit<Applied, "sha"> {
  readonly elsewhere: {
    readonly repoId: number;
    readonly commit: {
      readonly branch: string;
      readonly expect: Repo.Oid;
      readonly message: string;
      readonly edits: readonly {
        readonly path: string;
        readonly content: string;
      }[];
      readonly applies: PullAppliesIn;
    };
  };
}

/** The most reviewers and teams one request names (GitHub's cap), so a request stays bounded. */
const MAX_REVIEWERS = 15;
/** The most reviewers and teams one pull request has requested at a time, so every read of them is bounded. */
const MAX_REQUESTED = 100;

/**
 * The most refs/for refs one push carries: each opens or updates a pull request in the push's one
 * transaction, so the bound keeps its work fixed. Past it the whole push
 * is refused before anything is checked.
 */
const MAX_PROPOSALS = 20;

/** The ref a proposal's head is fetched at, and named by in the API (it has no branch). */
function proposalRef(number: number): string {
  return "pull/" + String(number) + "/head";
}

/** Where a push to refs/for/<branch>[%topic=<t>] proposes to: the base branch and the ref's topic. */
interface ProposalTarget {
  /** The base branch's short name. */
  readonly base: string;
  /** `%topic=` in the ref, or null for none (the push's `-o topic=` then, else ''). */
  readonly topic: string | null;
}

/**
 * refs/for/<branch>[%topic=<t>,...] → its base and topic; null for a ref
 * that isn't one, or names no branch. A base under refs/ must be a branch: a pull's base is one.
 */
function proposalTarget(ref: string): ProposalTarget | null {
  const FOR = "refs/for/";
  if (!ref.startsWith(FOR)) return null;
  let rest = ref.slice(FOR.length);
  let topic: string | null = null;
  const pct = rest.indexOf("%");
  if (pct >= 0) {
    for (const kv of rest.slice(pct + 1).split(","))
      if (kv.startsWith("topic=")) topic = kv.slice("topic=".length);
    rest = rest.slice(0, pct);
  }
  if (rest.startsWith("refs/heads/")) rest = rest.slice("refs/heads/".length);
  if (rest === "" || rest.startsWith("refs/")) return null;
  return { base: rest, topic };
}

/**
 * One side of a pull: a branch and the commit it pointed at when last read. The repository is an
 * id: the front resolves its owner and name in its one directory read, so a fork renamed never
 * rewrites a pull's rows.
 */
interface PullBranch {
  readonly ref: string;
  readonly oid: Repo.Oid;
  readonly repoId: number;
}

/** The `repoId` of a head whose repository was never here: a pull's copied from GitHub, from a fork there. It names nothing. */
const NEVER_HERE = 0;

/** The head side. A fork's head can be deleted under an open pull. */
interface PullHead extends PullBranch {
  /** When the fork holding the head was deleted, or null. */
  readonly goneAt: Repo.Millis | null;
}

/**
 * Why a fork's head isn't stored in the base: past the most one pull may take, or the most a repository
 * takes from authors who can't write to it; its author can't read the fork any longer, the fork no
 * longer has it, or it couldn't be copied. The owner's plan being full is the last: a pull's readers
 * aren't told of the owner's plan, and the owner is (billing.md).
 */
type PullHeadMissing =
  | "too-large"
  | "repo-limit"
  | "unreadable"
  | "gone"
  | "failed";

/**
 * What the base has stored of a head in another repository (forks/forks-copy.ts). Once `oid` is the
 * head's, the pull needs nothing from the fork. Until then it's read from the fork, for its author.
 */
interface PullHeadCopy {
  /** The last head stored here; null before the first. */
  readonly oid: Repo.Oid | null;
  /** Why the head isn't; null when it is, or its copy is on its way. */
  readonly missing: PullHeadMissing | null;
}

/**
 * What a person or an agent is told when the base can't keep its own copy of a fork's head, one
 * sentence for every surface that says it: what it is, and what to do.
 */
const HEAD_MISSING: Readonly<Record<PullHeadMissing, string>> = {
  "too-large":
    "These changes are too large for this repository to keep a copy. Keep the fork until this is merged: without it, they can't be read or merged here.",
  "repo-limit":
    "This repository keeps copies for people who can't write to it up to a limit, and has reached it. Keep the fork until this is merged: without it, these changes can't be read or merged here.",
  unreadable:
    "The author can't read the fork any longer, so its latest commits couldn't be copied here. They can be read again once the author has access and pushes, or reopens this.",
  gone: "The fork no longer has these commits, and they weren't copied here before they went. Push the branch to the fork again.",
  failed:
    "These commits couldn't be copied here. Keep the fork until this is merged, and push again, or close and reopen this, to retry.",
};

/** What's said of a head whose fork was deleted before its commits could be stored here. */
const HEAD_GONE =
  "The fork was deleted, and this repository has no copy of these commits, so they can't be read or merged here. They come back if its owner restores the fork, within 90 days of deleting it.";

/** What a reader is told of a head that isn't stored here; null when there's nothing to say. */
const headMissing = (
  pull: Pick<PullStored, "head" | "headCopy">,
): string | null =>
  pull.headCopy?.missing == null
    ? null
    : pull.head.goneAt === null
      ? HEAD_MISSING[pull.headCopy.missing]
      : HEAD_GONE;

interface PullMerged {
  readonly at: Repo.Millis;
  /** Somebody on GitHub, where it was merged there before it was copied here. */
  readonly by: Repo.Author;
  readonly oid: Repo.Oid;
  readonly method: PullMergedMethod;
}

/** Whether the head merges into the base cleanly, as last computed for the current head. */
type PullMergeable = "clean" | "conflicting" | "unknown";

/** Whose move it is, as one place decides it (the stored waiting-on every reader gets). */
interface PullWaitingOn {
  readonly kind: "author" | "reviewers" | "merger" | "nobody";
  readonly accounts: readonly Repo.AccountId[];
}

/**
 * What its author has to do next, once reviewed (githost#388): answer the changes asked for, or see to
 * merging what's approved, where they may write there.
 */
type PullAuthorsMove = "changes" | "approved";

/** The waiting-on as it's stored: with the author's move, absent where they have none, so a change of it is seen. */
interface PullStoredWaitingOn extends PullWaitingOn {
  readonly yours?: PullAuthorsMove;
  /** Whose review made it the author's: the newest that stands for it. */
  readonly yoursBy?: Repo.AccountId;
  /** The head whose conflict with the base its author, an agent, was told of (githost#1197). */
  readonly conflict?: Repo.Oid;
}

/** The reviews' outcome so far: the decisive verdict at the current head, else whether any spoke. */
type PullReviewState = "none" | "commented" | "approved" | "changes_requested";

interface PullAutoMerge {
  readonly enabledBy: Repo.Actor;
  /** Absent from 59's answers. */
  readonly enabledAt?: Repo.Millis | undefined;
  readonly method: PullMergeMethod;
  readonly commitTitle: string | null;
  readonly commitMessage: string | null;
}

/** Where a pull stands in its base's merge queue, if the base merges through one. */
interface PullQueueEntry {
  readonly position: number;
  readonly state: "queued" | "building" | "landing" | "failed";
  readonly enqueuedAt: Repo.Millis;
}

/** Provenance: the agent sessions that produced the pull's commits. */
interface PullSession {
  readonly sessionId: string;
  readonly agentId: Repo.AccountId;
  readonly attachedAt: Repo.Millis;
}

/** The engine's facts about the current head: mergeability and the diff's size. */
interface PullFacts {
  /** The head these facts are for; facts for an older head are ignored. */
  readonly head: Repo.Oid;
  readonly mergeable: PullMergeable;
  /** null: not computed. */
  readonly rebaseable: boolean | null;
  /** The size, each null until it's known: never 0 for a count nobody made. */
  readonly commits: number | null;
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly changedFiles: number | null;
}

interface PullRef extends Repo.Ref {
  readonly number: number;
}

interface PullDef extends PullRef {
  readonly head: PullHead;
  readonly base: PullBranch;
  readonly draft: boolean;
}

/** What the pulls aspect stores and reads: a pull without the merge aspect's parts. */
/** Why a pull request's commits aren't here: a removal let go of them, or it was copied without them. */
type PullCommitsGone = "removed" | "copied";

interface PullStored extends PullDef, Repo.Versioned {
  readonly issue: Issues.Val;
  /** Null for a head in this repository. */
  readonly headCopy: PullHeadCopy | null;
  /** Only where its commits aren't here: it has no diff then, and can't be reopened. */
  readonly commitsGone?: PullCommitsGone | undefined;
  readonly maintainerCanModify: boolean;
  /** A merged pull is closed too (its issue part's state). */
  readonly merged: PullMerged | null;
  readonly mergeable: PullMergeable;
  readonly rebaseable: boolean | null;
  readonly reviewState: PullReviewState;
  readonly waitingOn: PullWaitingOn;
  readonly requestedReviewers: readonly Repo.AccountId[];
  readonly requestedTeams: readonly number[];
  /** The author's relation when the pull was opened (its issue part's). */
  readonly authorRelation: Issues.AuthorRelation;
  /** The size against the base, null until the engine has counted this head. */
  readonly commits: number | null;
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly changedFiles: number | null;
  readonly reviewComments: number;
  /** 1 at opening, one more each time the head moves ("revision N"). */
  readonly revision: number;
  /** Read by GET /pulls/:n only (null in lists): the newest 20 (provenance-sql.ts MAX_PULL_SESSIONS). */
  readonly sessions: readonly PullSession[] | null;
  /** How many sessions the pull has been given, all told, beside `sessions`; null in lists. */
  readonly sessionsTotal: number | null;
}

/** What a pull does to a website, as far as githost can see (pulls-site.ts). */
interface PullSite {
  /**
   * Whether it changes one. "if-a-page": it changes what a page may use, such as a script, so it does where the
   * repository has a page.
   */
  readonly changes: "yes" | "if-a-page" | "no";
  /** Nothing on githost puts that site online. */
  readonly offline: boolean;
}

/** A pull as `POST /pulls` answers it. */
interface PullOpened extends PullStored {
  readonly site: PullSite;
}

/** A pull as GET /pulls lists it: its stored part, and where it stands in its base's queue. */
interface PullListed extends PullStored {
  /** Null when it isn't queued. */
  readonly queue: PullQueueEntry | null;
  /** Its head's checks, as its row marks them; null to a caller without checks:read. */
  readonly checks: PullListedChecks | null;
  /** Where it stands (`status=true`, `gh pr status`'s); absent when it wasn't asked. */
  readonly status?: PullListedStatus | undefined;
}

/**
 * How a pull stands against its base's rule, the same for every reader: the merge gate's answer with
 * no one's bypass applied.
 */
interface PullStanding {
  readonly mergeableState: Merge.MergeableState;
  /** What the reviews come to where the rule requires approvals; null where it requires none. */
  readonly decision:
    | "approved"
    | "changes_requested"
    | "review_required"
    | null;
  /** The base's rule: whether the head must hold the base's tip, and the approvals it requires; null without one. */
  readonly rule: {
    readonly strict: boolean;
    readonly approvals: number;
  } | null;
}

/** A listed pull's standing, and what `gh pr status` shows beside it. */
interface PullListedStatus extends PullStanding {
  readonly autoMerge: PullAutoMerge | null;
  /** Its head's checks as counts, with no context listed; null to a caller without checks:read. */
  readonly rollup: Ci.Rollup | null;
  /** Each reviewer's standing review, the most recent first, at most STATUS_VERDICTS. */
  readonly verdicts: PullVerdicts;
}

/** The most pulls one read answers `status` for: each is the gate's own reads. */
const MAX_STATUS = 30;
/** The reviewers' standing reviews a listed status carries. */
const STATUS_VERDICTS = 20;
/** The most pulls or issues one list read names by number. */
const MAX_NUMBERS = 100;

/**
 * A listed pull's checks at its head: every check run and status rolled up (null when none
 * reported; an error counts as failing), and the failing ones, required first, at most
 * PullsChecks.MAX_ROW_FAILING.
 */
interface PullListedChecks {
  readonly state: "success" | "failure" | "pending" | null;
  readonly failing: readonly PullFailingCheck[];
}

/**
 * A failing check a list row names: its context, whether the base's rule requires it, and what to
 * link it to: its check run (and a job's run), or a status's target URL.
 */
interface PullFailingCheck {
  readonly context: string;
  readonly required: boolean;
  readonly checkId: number | null;
  readonly runId: number | null;
  readonly url: string | null;
}

/** A commit's check runs and statuses in one word: failing over running over passing. */
type PullChecksState = "success" | "failure" | "pending";

/** Whether a pull that waits to be merged or reviewed is ready in truth: a check at its head may still run, or have failed, that no rule requires. */
interface PullApprovedChecks {
  /** Null: it waits for neither, nothing reported there, or the caller may not read checks. */
  readonly approvedChecks: PullChecksState | null;
}

/** The whole pull: its stored part, and its auto-merge and queue entry (the merge aspect's). */
interface PullVal extends PullStored {
  readonly autoMerge: PullAutoMerge | null;
  /** Read by GET /pulls/:n only (null in lists). */
  readonly queue: PullQueueEntry | null;
  /** Its whole entry in its base's queue, as GET /merge-queue lists it (GitHub's state, who queued it, its group); null when it isn't queued. */
  readonly queueEntry: MergeQueue.EntryVal | null;
  readonly queueRequired: boolean;
}

/** POST /pulls. The route resolves the branches to oids (and a fork's head to its repository). */
/**
 * A branch as POST /pulls names it. `oid` may be left out for this repository's own branches: the
 * op reads the tip in its transaction, so a front needn't resolve it first (and can't race a push).
 * A fork's head needs its oid, which the front reads from the fork's own object.
 */
interface PullBranchAsked {
  readonly ref: string;
  readonly oid?: Repo.Oid | undefined;
  readonly repoId: number;
}

interface PullCreate {
  readonly title: string;
  readonly body?: string | undefined;
  readonly head: PullBranchAsked;
  readonly base: PullBranchAsked;
  readonly draft?: boolean | undefined;
  readonly maintainerCanModify?: boolean | undefined;
}

/** PATCH /pulls/:n. Title, body and state go to the issue part. */
interface PullPatch {
  readonly title?: string | undefined;
  readonly body?: string | undefined;
  readonly state?: "open" | "closed" | undefined;
  /** The base: a branch here, so its `oid` may be left out. The one it has already changes nothing. */
  readonly base?: PullBranchAsked | undefined;
  readonly draft?: boolean | undefined;
  readonly maintainerCanModify?: boolean | undefined;
  /**
   * What whoever merges has to do, as an agent says it (githost#1057). There, even with nothing in it, the description
   * keeps the lists and the ticks it has now where these and `body` don't speak of them.
   */
  readonly mergeLists?: MergeLines | undefined;
}

/** POST /pulls/:n/merge. `expectedHead` refuses with conflict if the head moved. */
interface PullMerge {
  readonly method?: PullMergeMethod | undefined;
  readonly commitTitle?: string | undefined;
  readonly commitMessage?: string | undefined;
  readonly expectedHead?: Repo.Oid | undefined;
}

interface PullQuery extends Repo.PageParams {
  readonly state?: "open" | "closed" | "all" | undefined;
  /** A branch of this repository, or of a fork by id. */
  readonly head?: { readonly repoId: number; readonly ref: string } | undefined;
  readonly base?: string | undefined;
  /** These pulls alone (a search's results), at most MAX_NUMBERS. */
  readonly numbers?: readonly number[] | undefined;
  /** Answer each pull's `status`: at most MAX_STATUS a page. */
  readonly status?: boolean | undefined;
  readonly sort?: "created" | "updated" | undefined;
  readonly direction?: "asc" | "desc" | undefined;
}

type ReviewVerdict = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
type ReviewState =
  | "PENDING"
  | "COMMENTED"
  | "APPROVED"
  | "CHANGES_REQUESTED"
  | "DISMISSED";

interface ReviewRef extends Repo.Ref {
  readonly reviewId: number;
}

interface ReviewVal extends ReviewRef, Repo.Versioned {
  readonly pull: number;
  readonly author: Repo.Author;
  readonly authorRelation: Issues.AuthorRelation;
  readonly state: ReviewState;
  readonly body: string;
  /** The head the review was given against. */
  readonly commitOid: Repo.Oid;
  /** That head's revision ("revision N"); null while pending, or for a head no revision recorded. */
  readonly revision: number | null;
  /** null while pending. */
  readonly submittedAt: Repo.Millis | null;
  /** The agents its summary asked to look now; absent when it asked none. */
  readonly reach?: readonly Issues.ReachMark[];
  /**
   * On the pull request's page alone: the agents it told, such as its pull request's author, and when each heard it
   * (githost#1028); absent when it told none, or was given before this was kept.
   */
  readonly mentioned?: readonly Issues.MentionHeard[];
  /** The act that wrote it (acts.ts), which keeps its session; absent for one from before they were kept. */
  readonly act?: Acts.Id;
  /** The session its author wrote it in, absent unless the reader may open that session (acts-sessions.ts). */
  readonly session?: string;
}

/** POST /pulls/:n/reviews. Without `event`, the review stays pending (the author's draft). */
interface ReviewCreate {
  readonly event?: ReviewVerdict | undefined;
  readonly body?: string | undefined;
  readonly commitOid?: Repo.Oid | undefined;
  /** The base branch the reviewer's page showed: an approval is taken only on that one (pulls-base-read.ts). */
  readonly base?: string | undefined;
  readonly comments?: readonly ReviewCommentCreate[] | undefined;
  /** The reviewer's teams (code owners), resolved by the route. */
  readonly teams?: readonly number[] | undefined;
  /**
   * The accounts the summary mentions, in the order the text names them. A review tells at most 50
   * accounts in all, the first named.
   */
  readonly mentions?: readonly Repo.AccountId[] | undefined;
  /** The owner's teams it mentions, as slugs: the route expands them (NotifyTeams). */
  readonly mentionedTeams?: readonly string[] | undefined;
}

type DiffSide = "LEFT" | "RIGHT";

interface ReviewCommentCreate {
  readonly path: string;
  readonly body: string;
  /** The line it's on, or null for the whole file. */
  readonly line: number | null;
  readonly side?: DiffSide | undefined;
  readonly startLine?: number | undefined;
  readonly startSide?: DiffSide | undefined;
  /** The engine's diff hunk for the line, computed by the route. */
  readonly diffHunk?: string | undefined;
  /**
   * The head the commenter read the diff at. A comment whose head has moved since is refused (409),
   * so its line lands where it was read; in a review, it must be the review's own. A reply ignores
   * it: it sits where the comment it answers does.
   */
  readonly commitOid?: Repo.Oid | undefined;
  /**
   * A reply: the comment it answers (its thread's root or any reply in it). A reply sits on that
   * comment's path and line, whatever these say, as GitHub's does.
   */
  readonly inReplyTo?: number | undefined;
  /**
   * The accounts it mentions, in the order the text names them. A review tells at most 50 accounts
   * in all, the first named.
   */
  readonly mentions?: readonly Repo.AccountId[] | undefined;
  /** The owner's teams it mentions, as slugs: the route expands them (NotifyTeams). */
  readonly mentionedTeams?: readonly string[] | undefined;
}

/** What a review comment is on: a line of the diff, or a whole file of it (GitHub's subject_type). */
type CommentSubject = "line" | "file";

/** A comment on a line or a file of the diff. A thread is a root comment and its replies. */
interface ReviewCommentVal extends Repo.Ref, Repo.Versioned {
  readonly commentId: number;
  readonly pull: number;
  readonly reviewId: number | null;
  readonly author: Repo.Author;
  readonly authorRelation: Issues.AuthorRelation;
  readonly body: string;
  readonly path: string;
  readonly subject: CommentSubject;
  /**
   * A later push changed its line, or took its file out of the pull request. A push that only
   * changes the file leaves a comment on the whole of it as it was.
   */
  readonly outdated: boolean;
  /** null for a comment on a file, and once a line is outdated. */
  readonly line: number | null;
  readonly side: DiffSide;
  readonly startLine: number | null;
  readonly startSide: DiffSide | null;
  readonly commitOid: Repo.Oid;
  readonly originalCommitOid: Repo.Oid;
  /** The line it was written on; null for a comment on a file. */
  readonly originalLine: number | null;
  readonly originalStartLine: number | null;
  readonly diffHunk: string;
  readonly inReplyTo: number | null;
  readonly reactions: Issues.ReactionCounts;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis | null;
  /** The agents it asked to look now; absent when it asked none. */
  readonly reach?: readonly Issues.ReachMark[];
  /** Whether its thread is resolved. */
  readonly threadResolved: boolean;
  /** The commit its suggestion went in as, the latest where it did twice; absent where it hasn't. */
  readonly applied?: Repo.Oid;
  /** The act that wrote it (acts.ts), which keeps its session; absent for one from before they were kept. */
  readonly act?: Acts.Id;
  /** The session its author wrote it in, absent unless the reader may open that session (acts-sessions.ts). */
  readonly session?: string;
}

/** Who resolved a thread and when. One resolved on GitHub before it was copied here has no time: GitHub doesn't say. */
type ThreadResolved =
  | { readonly at: Repo.Millis; readonly by: Repo.Actor }
  | { readonly at: null; readonly by: Repo.Outsider };

interface ReviewThreadVal {
  /** The root comment's id. */
  readonly threadId: number;
  readonly pull: number;
  readonly path: string;
  readonly resolved: ThreadResolved | null;
  readonly outdated: boolean;
  /** Its first live comments, at most the read's per-thread cap. */
  readonly comments: readonly ReviewCommentVal[];
  /** The thread has more live comments than `comments` holds. */
  readonly more: boolean;
  /** Its live replies, all told (the root aside): kept with every write, never counted on read. */
  readonly replies: number;
}

/** Whether the caller may resolve and reopen a pull's threads, by the rule resolving one follows. */
interface ReviewThreadsCan {
  readonly canResolve: boolean;
}

/** GET /pulls/:n/threads. */
type ReviewThreadsPage = Repo.Page<ReviewThreadVal> & ReviewThreadsCan;

/** GET /pulls/:n/threads/:id. */
type ReviewThreadRead = ReviewThreadVal & ReviewThreadsCan;

/** A draft comment as it was written: what was asked, its id (kept when submitted), and the commit it's on. */
interface DraftComment extends ReviewCommentCreate {
  readonly commentId: number;
  readonly commitOid: Repo.Oid;
}

/** A draft comment in a pending review, and where its lines are now. */
interface PendingCommentVal extends DraftComment {
  /**
   * Its lines at the pull's head. Null where they changed since, or haven't been looked for
   * (pulls-lines.ts, `placeDrafts`), and for a whole file, which has none.
   */
  readonly at: {
    readonly line: number;
    readonly startLine: number | null;
  } | null;
}

/** A pending review as its author sees it: the review and its draft comments. */
interface PendingReviewVal {
  readonly review: ReviewVal;
  readonly comments: readonly PendingCommentVal[];
}

/** What a caller may do with a pull's reviews, beside the issue part's `Issues.Viewer`. */
type PullViewerAction = "review" | "approve" | "dismiss" | "resolve";

interface PullViewer extends Issues.Viewer {
  readonly pull: Readonly<Record<PullViewerAction, Issues.Allowance>>;
}

/**
 * A pull request's base has changed since its reader last read it: at their latest review, or, with none, as its
 * commits were pushed. What merging it does now that it didn't is `compare` of `read` and its head, with `onto` its
 * base and `wasOnto` this `oid`.
 */
interface PullBaseSince {
  /** The branch it went into then, and that branch's commit; null where that isn't known any more. */
  readonly ref: string;
  readonly oid: Repo.Oid | null;
  /** The latest change of its base: whose (null: githost's own), and when. */
  readonly by: Repo.AccountId | null;
  readonly at: Repo.Millis;
  /** The commit they read, and their review of it; null: they've reviewed none. */
  readonly read: Repo.Oid;
  readonly reviewId: number | null;
}

/** A page of reviews or threads: oldest first, or newest first. */
type PageOrder = "asc" | "desc";

/** What a submitted review can be. */
const SUBMITTED_STATES = [
  "COMMENTED",
  "APPROVED",
  "CHANGES_REQUESTED",
  "DISMISSED",
] as const;
type SubmittedState = (typeof SUBMITTED_STATES)[number];

/** How many threads the pull page carries, each with at most this many comments. */
const PAGE_THREADS = 30;
const PAGE_THREAD_COMMENTS = 10;
/** The most comment bytes (bodies and hunks) one page of threads carries; it ends early past it. */
const MAX_THREAD_BYTES = 4 * 1024 * 1024;

/** How many reviewers' standing reviews the pull page carries (PullVerdicts). */
const PAGE_VERDICTS = 100;

/**
 * A reviewer's verdict; one that was dismissed says what it was and what ended it, for as long as its version is kept: a new `base`,
 * a push (`stale`) or somebody (`dismiss`). Absent from 59's answers.
 */
interface PullVerdict extends ReviewVal {
  readonly ended?:
    | {
        readonly was: "APPROVED" | "CHANGES_REQUESTED";
        readonly by: "base" | "stale" | "dismiss";
      }
    | undefined;
}

/**
 * Each reviewer's standing review: their latest approval or change request (dismissed, when it was),
 * or their latest comment while they've given neither. The most recent first, at most PAGE_VERDICTS;
 * `total` counts every reviewer who has one.
 */
interface PullVerdicts {
  readonly items: readonly PullVerdict[];
  readonly total: number;
}

/**
 * GET /pulls/:n/page: everything the conversation tab reads, in one call. The timeline is the issue
 * part's window; `reviews` holds the reviews its `reviewed` events name, in that window only. The
 * merge box (merge aspect), files and commits (the code aspect) are read beside it.
 */
interface PullPageRead {
  readonly pull: PullStored & Partial<PullApprovedChecks>;
  readonly viewer: PullViewer;
  readonly timeline: Issues.TimelineWindow;
  readonly fresh: Issues.Fresh | null;
  /** The conversation's pinned comments, oldest first. */
  readonly pinned: readonly Issues.Pinned[];
  readonly reviews: readonly ReviewVal[];
  /** The sidebar's reviewers: each one's standing review, whatever the timeline window holds. */
  readonly verdicts: PullVerdicts;
  /** The newest PAGE_THREADS, oldest first; `next` is set when older ones are left out. */
  readonly threads: Repo.Page<ReviewThreadVal>;
  /**
   * How many comments others have left on lines since `since`, at most Issues.FRESH_MOST: replies, and those in no
   * review. A review's own are in it, and `fresh` counts that. 0 when it wasn't asked.
   */
  readonly freshLines: number;
  /** Every unresolved thread, shown or not, so a reader learns of those left out. */
  readonly unresolved: number;
  /**
   * The files it changes, a renamed one by both names, at most Overlaps.CAP_PATHS. Undefined once it isn't open, until
   * its newest push is measured, and in an answer from the version before (githost#931).
   */
  readonly changes?: readonly string[] | undefined;
  /**
   * It was merged, or its commits pushed to its base, by the very agent that opened it, and no person reviewed it
   * (githost#1114): so its page goes on showing what somebody would have judged it by. Absent otherwise.
   */
  readonly byItself?: true | undefined;
  /**
   * What its description says it's for, while it's open or landed `byItself`: only where the read asks, for a caller who may read the
   * issues here. Absent in an answer from the version before (githost#1095).
   */
  readonly asked?: Issues.Asked | undefined;
  /** The caller's own pending review, if they have one. */
  readonly pending: PendingReviewVal | null;
  readonly labels: Issues.Picker<Issues.LabelVal>;
  readonly milestones: Issues.Picker<Issues.MilestoneVal>;
}

/** How many reviews and comments (first and last) a pull view carries. */
const VIEW_PAGE = 100;

/**
 * GET /pulls/:n/view: a pull request with what an API client's one look at it reads, in one call
 * (the GraphQL front's pull request). The rollup is the head's, null when the caller can't read
 * checks; `required` is the base branch's required status check contexts.
 */
interface PullView {
  readonly pull: PullVal;
  /** The first VIEW_PAGE submitted reviews, oldest first. */
  readonly reviews: Repo.Page<ReviewVal>;
  /** The first VIEW_PAGE live comments, oldest first. */
  readonly comments: Repo.Page<Issues.CommentVal>;
  /** The last VIEW_PAGE live comments, oldest first. */
  readonly commentsLast: readonly Issues.CommentVal[];
  readonly rollup: Ci.Rollup | null;
  readonly required: readonly string[];
  readonly standing: PullStanding;
}

export type {
  PullMergeMethod as MergeMethod,
  PullMergedMethod as MergedMethod,
  PullBranch as Branch,
  PullBranchAsked as BranchAsked,
  PullHead as Head,
  PullHeadCopy as HeadCopy,
  PullHeadMissing as HeadMissing,
  PullMerged as Merged,
  PullMergeable as Mergeable,
  PullAuthorsMove as AuthorsMove,
  PullStoredWaitingOn as StoredWaitingOn,
  PullWaitingOn as WaitingOn,
  PullReviewState as ReviewStateSummary,
  PullAutoMerge as AutoMerge,
  PullQueueEntry as QueueEntry,
  PullSession as Session,
  PullFacts as Facts,
  PullRef as Ref,
  PullDef as Def,
  PullStored as Stored,
  PullOpened as Opened,
  PullSite as Site,
  PullBaseSince as BaseSince,
  PullListed as Listed,
  PullApprovedChecks as ApprovedChecks,
  PullChecksState as ChecksState,
  PullListedChecks as ListedChecks,
  PullListedStatus as ListedStatus,
  PullStanding as Standing,
  PullFailingCheck as FailingCheck,
  PullVal as Val,
  PullCreate as Create,
  PullPatch as Patch,
  PullMerge as Merge,
  PullQuery as Query,
  PageOrder,
  SubmittedState,
  ReviewVerdict,
  ReviewState,
  ReviewRef,
  ReviewVal,
  ReviewCreate,
  DiffSide,
  CommentSubject,
  ReviewCommentCreate,
  ReviewCommentVal,
  ReviewThreadVal,
  ReviewThreadRead,
  ReviewThreadsPage,
  ThreadResolved,
  PendingReviewVal,
  DraftComment,
  PendingCommentVal,
  PullViewerAction as ViewerAction,
  PullViewer as Viewer,
  PullPageRead as PageRead,
  PullView as View,
  PullVerdict as Verdict,
  PullVerdicts as Verdicts,
  ProposalTarget,
  Applied,
  AppliedElsewhere,
  PullApplies as Applies,
  PullCommitsGone as CommitsGone,
  PullAppliesIn as AppliesIn,
};
export {
  SUBMITTED_STATES,
  headMissing,
  HEAD_GONE,
  NEVER_HERE,
  MAX_STATUS,
  STATUS_VERDICTS,
  MAX_NUMBERS,
  MAX_PROPOSALS,
  proposalRef,
  proposalTarget,
  MAX_TRACKING,
  VIEW_PAGE,
  MAX_REVIEW_COMMENTS,
  MAX_REVIEWERS,
  MAX_REQUESTED,
  PAGE_THREAD_COMMENTS,
  PAGE_THREADS,
  PAGE_VERDICTS,
  MAX_THREAD_BYTES,
};
