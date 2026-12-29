// The issues aspect: issues (and the issue part of every pull request), their comments, labels,
// milestones, assignees, reactions and timeline, and the repository's one number sequence (shared
// by issues and pull requests). Its tables: issue_numbers, issues, labels,
// issue_labels, milestones, issue_assignees, issue_mentions, issue_comments, reactions,
// issue_events, issues_versions (migrations/issues).
import type * as Acted from "../acted/acted.ts";
import type * as Acts from "../acts/acts.ts";
import type { Judged } from "../repo/judged.ts";
import type * as Repo from "../repo/repo.ts";
import type { Role } from "../repo/actions.ts";

const REACTIONS = [
  "+1",
  "-1",
  "laugh",
  "confused",
  "heart",
  "hooray",
  "rocket",
  "eyes",
] as const;
type IssueReaction = (typeof REACTIONS)[number];

/** GitHub's own caps: labels and assignees on one issue. They keep every write bounded. */
const MAX_LABELS = 100;
/** Longest label name, in characters, made by itself or by naming it on an issue. */
const MAX_LABEL_NAME = 100;
const MAX_ASSIGNEES = 10;
/** Longest title and body (GitHub's 65536), in characters. */
const MAX_TITLE = 1024;
/** Of a commit's message, the most that is read for what it was asked for (GET /issues/asked). */
const MAX_ASKED_TEXT = 2_000;
const MAX_BODY = 65_536;
/** Possible duplicates: how many open issues, newest first, are looked through, and how many answered. */
const SIMILAR_READ = 500;
const SIMILAR_MAX = 5;
/**
 * GitHub's sub-issue caps: sub-issues under one parent, and levels of nesting (a parent with no parent
 * is level 1). The first keeps a reorder, which renumbers the siblings, bounded; the second, the walk
 * up an issue's parents that refuses a loop.
 */
const MAX_SUB_ISSUES = 100;
/** The most issues one is blocked by, and the most it blocks. */
const MAX_DEPENDENCIES = 50;
/**
 * The most issues a new link's check for a loop reaches (IssuesSql.blocksThrough). Each blocks at most
 * MAX_DEPENDENCIES, so the check reads at most about 200 × 50 links. A loop longer than that isn't
 * seen, and the link is made: refusing one nobody could check would hold up real work.
 */
const MAX_LOOP_WALK = 200;
const MAX_SUB_DEPTH = 8;

/** Counts per reaction, and the total. */
interface IssueReactionCounts {
  readonly total: number;
  readonly counts: Readonly<Record<IssueReaction, number>>;
}

/** What a reaction is on: an issue, an issue comment, or a pull request's review comment. */
type IssueReactionSubject = "issue" | "issue-comment" | "review-comment";

/** One person's reaction, for GET …/reactions. */
interface IssueReactionVal {
  readonly subject: IssueReactionSubject;
  readonly subjectId: number;
  readonly account: Repo.AccountId;
  readonly content: IssueReaction;
  readonly at: Repo.Millis;
}

/** A reaction POSTed: the caller's, and whether it's new (201) or one they'd already made (200). */
interface IssueReactionMade extends IssueReactionVal {
  readonly created: boolean;
}

type IssueState = "open" | "closed";
type IssueStateReason = "completed" | "not_planned" | "reopened" | "duplicate";
type IssueLockReason = "off-topic" | "too heated" | "resolved" | "spam";

/**
 * The author's relation to the repository when they wrote it (GitHub's author_association), kept at
 * write, and again when the author rewrites it (issues-ops.ts `rewriting`): people gate workflows on
 * it, so someone since removed mustn't pass on new words. Display and payloads only, never a trust
 * decision here. An import says "contributor" for whoever it could name: git shows their commit, not the
 * role they had.
 */
type IssueAuthorRelation =
  | "owner"
  | "member"
  | "collaborator"
  | "contributor"
  | "first-time"
  | "none";

/** The relations that may usually write in a repository, and so merge there. */
const WRITERS: ReadonlySet<string> = new Set<IssueAuthorRelation>([
  "owner",
  "member",
  "collaborator",
]);

/** What a number was given to: the one sequence is shared. */
type IssueNumberKind = "issue" | "pull";

/**
 * Who is acting and what they may do, as the route's can() answered it. Ops decide the per-field
 * rules (an author edits their own comment; labels need triage) from it, inside one transaction.
 * Only repo/acting.ts makes one, so code that acts for someone without asking can(), which refuses a
 * stopped agent, doesn't compile.
 */
type IssueActing = IssueActingFacts & Judged;

/** What an Acting says. */
interface IssueActingFacts {
  readonly actor: Repo.Actor;
  /** Who they are here and what their credential lets them do (acts.ts): what they make points at it. */
  readonly act: Acts.Def;
  /** The caller's role here; null for a caller with only a token's reach (read). */
  readonly role: Role | null;
  /** The caller's relation, kept on what they write. */
  readonly relation: IssueAuthorRelation;
  /**
   * The caller's credential could start an agent by hand (auth's requireFullCredential): a person's
   * signed-in session or full-access token, or an agent's own session. Absent for a fine-grained
   * token, a CI job, a connector, and wherever no can() answered (a ref write's author).
   */
  readonly full?: true | undefined;
  /** The organization that owns this repository, where one does, as can() answered. */
  readonly ofOrg?: Repo.AccountId | undefined;
}

interface IssueRef extends Repo.Ref {
  readonly number: number;
}

interface IssueDef extends IssueRef {
  readonly title: string;
  readonly body: string;
  readonly author: Repo.Author;
}

/**
 * Whom a value names when no account here is known for it (a commit's author by an address githost
 * didn't write): no account has this id, so the fronts show GitHub's "ghost".
 */
const NOBODY: Repo.AccountId = 0;

/** What a write of an issue's or a pull request's labels answers: it, after, or for a caller who may label it and not read it, LabelsNamed. */
type Labeled = IssueVal | LabelsNamed;

/** Those of its labels the caller named that it has now, and nothing else of it. */
interface LabelsNamed {
  readonly labels: readonly LabelVal[];
}

interface IssueVal extends IssueDef, Repo.Versioned {
  /** Absent while its description is as first written. */
  readonly edited?: LastEdit | undefined;
  /** True for a pull request's issue part. Its pull fields come from the pulls aspect. */
  readonly isPull: boolean;
  readonly authorRelation: IssueAuthorRelation;
  readonly state: IssueState;
  readonly stateReason: IssueStateReason | null;
  readonly locked: boolean;
  readonly lockReason: IssueLockReason | null;
  readonly labels: readonly LabelVal[];
  readonly assignees: readonly Repo.AccountId[];
  readonly milestone: MilestoneVal | null;
  readonly comments: number;
  readonly reactions: IssueReactionCounts;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
  readonly closedAt: Repo.Millis | null;
  readonly closedBy: Repo.Author | null;
  /** A pull request's merge time; null for an issue and an unmerged pull request. */
  readonly mergedAt: Repo.Millis | null;
  /** Its parent's number (GitHub's sub-issues), null for none or for one in another repository. */
  readonly parent: number | null;
  /**
   * Its parent in another repository, as this end of the link names it: a link there only while
   * the parent's end agrees (issues-subs.ts), so whoever shows it asks the parent's repository, as
   * the reader. Null for none or one here.
   */
  readonly parentElsewhere: IssueElsewhere | null;
  /** Its sub-issues, counted: GitHub's sub_issues_summary. */
  readonly subIssues: IssueSubIssues;
  /** Its dependencies, counted: GitHub's issue_dependencies_summary. Blocked while blockedBy > 0. */
  readonly dependencies: IssueDependencyCounts;
  /** Its type (GitHub's issue types), null for none. */
  readonly type: IssueTypeVal | null;
  /** The session its author wrote it in, absent unless the reader may open that session (acts-sessions.ts). */
  readonly session?: string;
}

/** An issue type as a write names it: by name (REST's `type`) or by its id (GraphQL's `issueTypeId`). */
type IssueTypeRef = string | number;

/** An issue's type (GitHub's issue types): its organization's, as this repository last read them. */
interface IssueTypeVal {
  readonly typeId: number;
  readonly name: string;
  readonly description: string | null;
  readonly color: string | null;
  readonly isEnabled: boolean;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
}

/**
 * How long the owner's issue types, as read, name issues' types before they're read again: a rename
 * or a deletion shows within it.
 */
const TYPES_HELD_MS = 60_000;

/** An issue's sub-issues, counted: all of them, and those closed as done (GitHub's `completed`). */
interface IssueSubIssues {
  readonly total: number;
  readonly completed: number;
}

/** An issue's dependencies, counted: those open, and all of them (GitHub's total_*). */
interface IssueDependencyCounts {
  readonly blockedBy: number;
  readonly blocking: number;
  readonly totalBlockedBy: number;
  readonly totalBlocking: number;
}

/** The counts of an issue with no dependencies: a pull request's always. */
const NO_DEPENDENCIES: IssueDependencyCounts = {
  blockedBy: 0,
  blocking: 0,
  totalBlockedBy: 0,
  totalBlocking: 0,
};

/** An issue as a link to it shows it: its number, title and state. */
interface IssueHead {
  readonly number: number;
  readonly title: string;
  readonly state: IssueState;
  readonly stateReason: IssueStateReason | null;
}

/** GET /issues/:n/family: its parent, its sub-issues in their order, and its dependencies, as links show them. */
interface IssueFamily extends IssueDependencies {
  readonly parent: IssueHead | null;
  /** Its parent in another repository, as this end names it (IssueVal's `parentElsewhere`). */
  readonly parentElsewhere: IssueElsewhere | null;
  /** Those here. */
  readonly subIssues: readonly IssueHead[];
  /** Every sub-issue, here or in another repository, in their one order. */
  readonly subIssueOrder: readonly SubIssueKey[];
}

/** A pull request as the issue it closes shows it. */
interface IssueClosingPull {
  readonly number: number;
  readonly title: string;
  readonly state: IssueState;
  readonly merged: boolean;
  readonly draft: boolean;
  readonly author: Repo.Author;
}

/**
 * GET /issues/:n/closing: for a pull request into the default branch, the issues here its description
 * closes when it merges ("Fixes #3"); for an issue, the pull requests here that close it so.
 */
interface IssueClosing {
  readonly issues: readonly IssueHead[];
  readonly pulls: readonly IssueClosingPull[];
}

/** An issue's newest rename, by somebody else than whoever opened it. */
interface IssueRenamed {
  readonly at: Repo.Millis;
  readonly by: Repo.Author;
  /** Its title before. */
  readonly from: string;
}

/** An issue a pull request says it's for: what whoever opened it asked, and has added since. */
interface IssueRequest {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly author: Repo.Author;
  readonly createdAt: Repo.Millis;
  /** Absent while its words are as first written. */
  readonly edited?: LastEdit | undefined;
  /** Present when somebody else gave it the title it has. */
  readonly renamed?: IssueRenamed | undefined;
  /** The newest comments there by whoever opened it, oldest first. */
  readonly later: readonly CommentVal[];
  /** Whether they may have written more there before those. */
  readonly earlier: boolean;
}

/** What a pull request's description says it's for (issues-asked.ts). */
interface IssueAsked {
  /** The issues here it closes with a keyword, the first few with their words. */
  readonly requests: readonly IssueRequest[];
  /** Others it closes here. */
  readonly more: readonly IssueHead[];
  /** Those it says it closes in another repository. */
  readonly elsewhere: readonly {
    readonly repo: string;
    readonly number: number;
  }[];
  /** Issues here it names and doesn't close. */
  readonly mentions: readonly IssueHead[];
}

/** One end of a dependency, as the other shows it: the issue, its repository, and when it was linked. */
interface IssueDependency extends IssueHead {
  readonly repoId: number;
  readonly createdAt: Repo.Millis;
  readonly addedAt: Repo.Millis;
}

/** PUT /issues/:n/dependencies/blocked_by: the issues to take off and put on, at most MAX_DEPENDENCIES each. */
interface BlockedByChange {
  readonly add: readonly number[];
  readonly remove: readonly number[];
}

/** What blocks it and what it blocks, the latest linked first. */
interface IssueDependencies {
  readonly blockedBy: readonly IssueDependency[];
  readonly blocking: readonly IssueDependency[];
  /**
   * Those in other repositories, the latest linked first (issues-deps-away.ts): ids only, for a reader
   * to read as themselves. Absent where a read doesn't give them.
   */
  readonly away?: {
    readonly blockedBy: readonly IssueDependencyElsewhere[];
    readonly blocking: readonly IssueDependencyElsewhere[];
  };
}

/** The other end of a dependency in another repository, and when it was linked. */
interface IssueDependencyElsewhere extends IssueElsewhere {
  readonly addedAt: Repo.Millis;
}

/** An issue in another repository, as a link to it keeps it: its repository's id and its number, nothing else. */
interface IssueElsewhere {
  readonly repoId: number;
  readonly number: number;
}

/** A sub-issue as its parent's order names it: one here (`repoId` null) or in another repository. */
interface SubIssueKey {
  readonly repoId: number | null;
  readonly number: number;
}

/**
 * GET /issues/:n/sub_issues: a page of its sub-issues in their order. `items` are those here, whole;
 * `order` is the page's every sub-issue, here or elsewhere, so a reader that can open the others
 * puts them in their places.
 */
interface SubIssuePage {
  readonly items: readonly IssueVal[];
  readonly order: readonly SubIssueKey[];
  readonly next: string | null;
}

/**
 * PUT /issues/:n/parent-elsewhere, at the sub-issue's end: `parent` in repository `repoId` taken as
 * its parent. The answer says how many levels hang from it, itself included, for the parent's end
 * to judge the depth.
 */
interface ParentElsewhereTake {
  readonly parent: IssueElsewhere;
  readonly replaceParent: boolean;
}

/** POST /issues/:n/sub-issues-elsewhere, at the parent's end: `sub`, `below` levels deep, made its last. */
interface SubIssueElsewhereAdd {
  readonly sub: IssueElsewhere;
  readonly below: number;
}

/** Which side of a dependency an issue keeps another on: what blocks it, or what it blocks. */
type DependencySide = "blocked_by" | "blocking";

/** PUT /issues/:n/dependencies-elsewhere: this end of a dependency with `other`, in another repository. */
interface DependencyElsewhereAdd {
  readonly side: DependencySide;
  readonly other: IssueElsewhere;
  /** Whether the other issue is open, as its repository said a moment ago. */
  readonly open: boolean;
  /** The other issue's repository is another owner's. */
  readonly otherOwner: boolean;
  /**
   * What the other end was told of this issue's state, if it was: when that isn't so by now, it's told
   * again (issues/dep-tell), so a close between the two ends' writes isn't lost.
   */
  readonly told?: boolean | undefined;
}

/** POST /issues/:n/dependency-link, from the other end: dropped (`open` null), or its issue open or closed. */
interface DependencyTell {
  readonly side: DependencySide;
  readonly other: IssueElsewhere;
  readonly open: boolean | null;
  /** For a drop: who dropped it at the other end, this end's actor too. */
  readonly actor: Repo.Actor | null;
}

/** GET /issues/:n/dependencies/:side: a page of those here, and on the first, every one elsewhere. */
interface DependencyPage {
  readonly items: readonly IssueVal[];
  readonly next: string | null;
  /** Those in other repositories, the latest linked first (at most MAX_DEPENDENCIES): the first page's. */
  readonly elsewhere: readonly IssueElsewhere[];
}

/** POST /issues/:n/sub_issues: the issue made one of this one's sub-issues, last among them. */
interface SubIssueAdd {
  readonly subIssue: number;
  /** Take it from the parent it has, if any; without it, one that has a parent is a 422. */
  readonly replaceParent: boolean;
}

/** PATCH /issues/:n/sub_issues/priority: a sub-issue moved just after or just before a sibling. */
interface SubIssueMove {
  readonly subIssue: SubIssueKey;
  readonly after?: SubIssueKey | undefined;
  readonly before?: SubIssueKey | undefined;
}

/** POST /issues. Unknown label names are created, as GitHub does. */
interface IssueCreate {
  readonly title: string;
  readonly body?: string | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly assignees?: readonly Repo.AccountId[] | undefined;
  readonly milestone?: number | null | undefined;
  /** Its issue type, by name or id (triage; dropped for others, as labels are). */
  readonly type?: IssueTypeRef | null | undefined;
  /**
   * The issue template it was written from, by its file's name in `.github/ISSUE_TEMPLATE/`. For a
   * filer without triage the repository sets the labels, assignees and type that file names
   * (issues-from-template.ts); with triage they've chosen their own, and it says nothing.
   */
  readonly template?: string | undefined;
}

/** What an issue template set on an issue as it was opened, by somebody who may not: all of it known here. */
interface IssueFromTemplate {
  /** The template's name, which the timeline gives as who did it. */
  readonly name: string;
  readonly labels: readonly LabelVal[];
  /** Each may be assigned here. */
  readonly assignees: readonly Repo.AccountId[];
  readonly type: IssueTypeRef | null;
}

/** PATCH /issues/:n. Title and body: the author or triage. The rest: triage. */
interface IssuePatch {
  readonly title?: string | undefined;
  /** The title the edit began from: 409 when it has changed since (IssuesOps.mustBeAsRead). */
  readonly titleWas?: string | undefined;
  readonly body?: string | undefined;
  /** The body the edit began from, as `titleWas`. */
  readonly bodyWas?: string | undefined;
  readonly state?: IssueState | undefined;
  readonly stateReason?: IssueStateReason | null | undefined;
  readonly labels?: readonly string[] | undefined;
  /**
   * The labels the edit began from: only what `labels` changes of them is done, so one put on or taken off since stays as
   * it is (githost#1170). Absent, `labels` is the whole set, as GitHub's API has it.
   */
  readonly labelsWas?: readonly string[] | undefined;
  readonly assignees?: readonly Repo.AccountId[] | undefined;
  /** The assignees the edit began from, as `labelsWas`. */
  readonly assigneesWas?: readonly Repo.AccountId[] | undefined;
  readonly milestone?: number | null | undefined;
  /** Its issue type by name or id, null for none (triage). */
  readonly type?: IssueTypeRef | null | undefined;
}

/** A checklist item's longest text, in characters. */
const MAX_ITEM = 1024;

/** POST /issues/:n/promote: the issue's unticked checklist item `item` made an issue of its own. */
interface IssuePromotion {
  readonly item: string;
  /** The new issue's title; the item's text when not given. */
  readonly title?: string | undefined;
  readonly body?: string | undefined;
}

/** The issue an item became. */
interface IssuePromoted {
  readonly number: number;
  /** Why it isn't the issue's sub-issue, when it couldn't be made one; null when it is. */
  readonly parentRefused: string | null;
}

/** PUT/DELETE /issues/:n/lock. */
interface IssueLock {
  readonly locked: boolean;
  readonly reason?: IssueLockReason | undefined;
}

/** GET /issues filters. */
interface IssueQuery extends Repo.PageParams {
  /** These alone (a search's results), at most 100. */
  readonly numbers?: readonly number[] | undefined;
  readonly state?: IssueState | "all" | undefined;
  readonly labels?: readonly string[] | undefined;
  /** `quiet`: an agent that's been quiet here for days (acted.ts), one of several among them. */
  readonly assignee?: Repo.AccountId | "none" | "any" | "quiet" | undefined;
  readonly author?: Repo.AccountId | undefined;
  readonly mentioned?: Repo.AccountId | undefined;
  readonly milestone?: number | "none" | "any" | undefined;
  /** An issue type's name, or GitHub's `none` (no type) and `*` (any type). */
  readonly type?: string | undefined;
  readonly since?: Repo.Millis | undefined;
  readonly sort?: "created" | "updated" | "comments" | undefined;
  readonly direction?: "asc" | "desc" | undefined;
  /** Include pull requests (GitHub's issue lists do). */
  readonly pulls?: boolean | undefined;
}

interface CommentRef extends Repo.Ref {
  readonly commentId: number;
}

interface CommentDef {
  readonly issue: number;
  readonly author: Repo.Author;
  readonly body: string;
}

/** How a mentioned agent hears a comment: interrupted or woken now, or at its next pause. */
type ReachChoice = "now" | "send";
/** A comment's judged reach choices, by mentioned account, in mention order (issues-reach.ts). */
type ReachChoices = ReadonlyMap<Repo.AccountId, ReachChoice>;

/** An agent a comment mentions, and when it heard it: null until its session took the mention in. */
interface MentionHeard {
  readonly accountId: Repo.AccountId;
  readonly heard: {
    readonly at: Repo.Millis;
    readonly session: string | null;
  } | null;
}

/**
 * Who last changed the words of a description or a comment, and when (githost#1101). Ticking a box in it isn't a change
 * of its words. `by` is undefined where nobody kept who it was, as for one edited on GitHub before it was copied here.
 */
interface LastEdit {
  readonly at: Repo.Millis;
  readonly by?: Repo.AccountId | undefined;
}

/** Who pinned a comment to the top of its conversation, and when. */
interface CommentPin {
  readonly at: Repo.Millis;
  readonly by: Repo.AccountId;
}

/** The most comments pinned on one issue or pull request: what's pinned is read whole, on every visit. */
const MAX_PINNED = 10;

/** An agent a comment asked to look now, as its reads show it. */
interface ReachMark {
  readonly accountId: Repo.AccountId;
  readonly act: "now";
}

interface CommentVal extends CommentRef, CommentDef, Repo.Versioned {
  readonly authorRelation: IssueAuthorRelation;
  readonly reactions: IssueReactionCounts;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis | null;
  /** Absent while it's as first written. */
  readonly edited?: LastEdit | undefined;
  /** Absent unless it's pinned. */
  readonly pin?: CommentPin;
  /** The agents it asked to look now; absent when it asked none. */
  readonly reach?: readonly ReachMark[];
  /** The agents assigned here that it wasn't for, who read it at their next turn (githost#1106). Absent: none. */
  readonly waits?: readonly Repo.AccountId[];
  /**
   * The agents it mentions, in mention order, and when each heard it (program#379); absent when it
   * mentions none. The API shows them to the comment's author, and each to its agent's owner.
   */
  readonly mentioned?: readonly MentionHeard[];
  /** The act that wrote it (acts.ts), which keeps its session; absent for one from before they were kept. */
  readonly act?: Acts.Id;
  /** The session its author wrote it in, absent unless the reader may open that session (acts-sessions.ts). */
  readonly session?: string;
}

interface LabelRef extends Repo.Ref {
  readonly labelId: number;
}

interface LabelDef {
  readonly name: string;
  /** Six lowercase hex digits, no `#`. */
  readonly color: string;
  readonly description: string | null;
}

interface LabelVal extends LabelRef, LabelDef {
  readonly isDefault: boolean;
}

/**
 * PUT /labels/:name (create or edit). A rename gives `newName`. `only` holds it to one of the two, as
 * GitHub's API does: `new` refuses a name that's taken, `existing` one no label has.
 */
interface LabelSave {
  readonly name: string;
  readonly only?: "new" | "existing" | undefined;
  readonly newName?: string | undefined;
  readonly color?: string | undefined;
  readonly description?: string | null | undefined;
}

interface MilestoneRef extends Repo.Ref {
  readonly number: number;
}

interface MilestoneDef {
  readonly title: string;
  readonly description: string | null;
  readonly dueOn: Repo.Millis | null;
}

interface MilestoneVal extends MilestoneRef, MilestoneDef {
  readonly state: IssueState;
  readonly creator: Repo.Author;
  readonly openIssues: number;
  readonly closedIssues: number;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
  readonly closedAt: Repo.Millis | null;
}

/** POST /milestones (no number) or PATCH /milestones/:n. */
interface MilestoneSave {
  readonly number?: number | undefined;
  readonly title?: string | undefined;
  readonly description?: string | null | undefined;
  readonly dueOn?: Repo.Millis | null | undefined;
  readonly state?: IssueState | undefined;
}

/**
 * Set when a retired agent's work was handed back: the agent it came from, which the page names
 * ("handed back from X, who was retired"). A Repo.Actor, written as a type literal so it stays
 * assignable to an event's JSON.
 */
type IssueHandedFrom = {
  readonly accountId: Repo.AccountId;
  readonly ownerId: Repo.AccountId | null;
};

/**
 * Whose stop put down a merge they had arranged: the agent, and the login of who stopped it, or null
 * when it was revoked or retired. A type, so it's assignable to an event's JSON.
 */
type IssueStoppedAgent = {
  readonly accountId: Repo.AccountId;
  readonly ownerId: Repo.AccountId | null;
  readonly by: string | null;
};

/**
 * What a merge skipped of its base's rules (bypass): the pattern of the most specific one skipped; each
 * blocker the merge box would have listed for anyone else, by GitHub's rule name and the box's short reason,
 * with the patterns of the rules that asked for it (absent on a merge from when one rule held a branch); and the
 * required checks that hadn't passed at the head. A type literal, so it stays assignable to an
 * event's JSON.
 */
type IssueBypass = {
  readonly pattern: string | null;
  readonly skipped: readonly {
    readonly rule: string;
    readonly reason: string;
    readonly patterns?: readonly string[];
  }[];
  readonly checks: readonly {
    readonly context: string;
    readonly state: "pending" | "failure" | "reported";
  }[];
};

/**
 * A timeline event and its facts, one shape per event, so readers (github-shapes, the pages) switch
 * on `event` and know each key. Accounts are ids.
 */
/**
 * A pull request's approvals as githost gave it another base. "kept": merging it there changes what they
 * approved, and nothing else. Otherwise they were dismissed: "different", it changes something else there;
 * "unknown", that can't be told (it conflicts, or is too large to compare); "limited", it's the same, but no one who
 * approved may approve into that branch.
 */
type ApprovalsMoved = "kept" | "different" | "unknown" | "limited";

type IssueEventData =
  | {
      readonly event: "closed";
      readonly stateReason: IssueStateReason | null;
      /** The commit or pull request that closed it, if one did. */
      readonly commitOid: Repo.Oid | null;
      readonly pull: number | null;
    }
  | { readonly event: "reopened" }
  | {
      /** Moved on the repository's board, GitHub's project card event: from a column (null: none the board had) to another. */
      readonly event: "moved_columns_in_project";
      readonly column: string;
      readonly from: string | null;
    }
  | {
      readonly event: "labeled" | "unlabeled";
      readonly label: { readonly name: string; readonly color: string };
      /** Set by the issue template of this name, as the issue was opened: the event has no actor. */
      readonly template?: string;
    }
  | {
      readonly event: "assigned" | "unassigned";
      readonly assignee: Repo.AccountId;
      readonly handedFrom?: IssueHandedFrom;
      /** As a label's. */
      readonly template?: string;
    }
  | {
      readonly event: "milestoned" | "demilestoned";
      readonly milestone: { readonly number: number; readonly title: string };
    }
  | {
      readonly event: "renamed";
      readonly from: string;
      readonly to: string;
    }
  | { readonly event: "locked"; readonly lockReason: IssueLockReason | null }
  | { readonly event: "unlocked" }
  | {
      readonly event: "referenced";
      readonly commitOid: Repo.Oid;
    }
  | {
      readonly event: "cross-referenced";
      /** The issue or pull request that mentioned this one, here or in another repository. */
      readonly sourceRepoId: number;
      readonly sourceNumber: number;
      /** Whether another repository's source is a pull request; absent for one here. */
      readonly sourceIsPull?: boolean;
      /**
       * The comment here that named this one; absent when the source's own body did, and for a source
       * elsewhere. Its words are read from it (IssueSource.sentence), never kept.
       */
      readonly sourceComment?: number | null;
    }
  | {
      readonly event: "merged";
      readonly commitOid: Repo.Oid;
      /** Merged past its base's rule; absent when nothing was skipped (and before this was kept). */
      readonly bypass?: IssueBypass;
    }
  | {
      /** New commits on a pull request's head; pushed past what was there, it's force_pushed. Ours. */
      readonly event: "head_ref_pushed" | "head_ref_force_pushed";
      readonly before: Repo.Oid;
      readonly after: Repo.Oid;
    }
  | {
      readonly event: "head_ref_deleted";
      /** The branch, when that's what was deleted; without it, the fork that held it was. */
      readonly ref?: string;
    }
  | { readonly event: "head_ref_restored" }
  | {
      /** A review thread settled or reopened (PullsOps.resolveThread), by the event's actor. */
      readonly event: "review_thread_resolved" | "review_thread_unresolved";
      /** The thread: its first comment's id, as the threads routes name it. */
      readonly threadId: number;
    }
  | {
      readonly event: "review_requested" | "review_request_removed";
      /** A person or agent, or a team: exactly one is set. */
      readonly reviewer: Repo.AccountId | null;
      readonly team: number | null;
      readonly handedFrom?: IssueHandedFrom;
    }
  | {
      readonly event: "review_dismissed";
      readonly reviewId: number;
      readonly message: string;
    }
  | {
      readonly event: "base_ref_changed";
      readonly from: string;
      readonly to: string;
    }
  /** Its base branch was deleted, which closed it: the closing is an event of its own. */
  | { readonly event: "base_ref_deleted"; readonly ref: string }
  | {
      /** Its base branch `from` was deleted once pull request `pull` had merged it, so it merges into `to` now. */
      readonly event: "automatic_base_change_succeeded";
      readonly from: string;
      readonly to: string;
      readonly pull: number;
      /** What became of its approvals; absent when it had none. */
      readonly approvals?: ApprovalsMoved;
    }
  | { readonly event: "ready_for_review" | "convert_to_draft" }
  | {
      readonly event: "auto_merge_enabled";
      readonly reason: string | null;
    }
  | {
      readonly event: "auto_merge_disabled";
      readonly reason: string | null;
      readonly handedFrom?: IssueHandedFrom;
      /** Who turned it on was stopped: githost turned it off. */
      readonly stopped?: IssueStoppedAgent;
    }
  | {
      /** Auto-merge couldn't land it (a push hook, its enabler's path grants, its method) and is off; the page shows why. */
      readonly event: "auto_merge_refused";
      readonly reason: string | null;
    }
  | { readonly event: "added_to_merge_queue" }
  | {
      readonly event: "removed_from_merge_queue";
      readonly code: QueueRemoval;
      /** The hook's lines for BRANCH_PROTECTIONS, else null. */
      readonly detail: string | null;
      /** CI_FAILURE, CI_TIMEOUT: the required checks its queued merge didn't pass, and what reported each. */
      readonly checks?: readonly QueueCheck[];
      /** Who entered it was stopped: githost took it out. */
      readonly stopped?: IssueStoppedAgent;
    }
  | {
      /** A review was submitted: the pulls aspect's review, read by id. */
      readonly event: "reviewed";
      readonly reviewId: number;
      readonly state:
        | "COMMENTED"
        | "APPROVED"
        | "CHANGES_REQUESTED"
        | "DISMISSED";
    }
  | {
      /** Its type set, changed or taken off (GitHub's issue_type_added, _changed, _removed): by name, as it was. */
      readonly event:
        | "issue_type_added"
        | "issue_type_changed"
        | "issue_type_removed";
      readonly typeName: string | null;
      readonly fromName: string | null;
      /** As a label's. */
      readonly template?: string;
    }
  | {
      /**
       * Sub-issues (GitHub's timeline events of the same names): on the parent, `sub_issue_added` or
       * `_removed` naming the sub-issue; on the sub-issue, `parent_issue_added` or `_removed` naming
       * the parent.
       */
      readonly event:
        | "sub_issue_added"
        | "sub_issue_removed"
        | "parent_issue_added"
        | "parent_issue_removed";
      readonly issue: number;
      /** The other issue's repository, when it's another (issues-subs.ts): only readers who can open it see which. */
      readonly repoId?: number;
    }
  | {
      /**
       * Issue dependencies (GitHub's BlockedByAddedEvent and the rest): on the blocked issue,
       * `blocked_by_added` or `_removed` naming the issue that blocks it; on that one,
       * `blocking_added` or `_removed` naming the blocked issue.
       */
      readonly event:
        | "blocked_by_added"
        | "blocked_by_removed"
        | "blocking_added"
        | "blocking_removed";
      readonly issue: number;
      /** The other issue's repository, when it's another (issues-deps-away.ts): only readers who can open it see which. */
      readonly repoId?: number;
    }
  | {
      /**
       * A comment was deleted (GitHub's timeline event of the same name). It stays in its history for
       * the restore window, so the page can link who may restore it there: the comment's author, or
       * someone with triage.
       */
      readonly event: "comment_deleted";
      readonly comment: number;
      readonly commentAuthor: Repo.AccountId;
    }
  | {
      /** A comment was pinned to the top of the conversation, or taken down from there (githost/githost#901). */
      readonly event: "comment_pinned" | "comment_unpinned";
      readonly comment: number;
      readonly commentAuthor: Repo.AccountId;
    }
  | {
      /** A prior version was restored from the history (undo). */
      readonly event: "restored";
      readonly thing: string;
      readonly version: number;
    };

type IssueEventName = IssueEventData["event"];

/** Why a pull left the merge queue: GitHub's MergeQueueEntry removal reasons. */
/**
 * A required check a pull request's queued merge didn't pass, as it left the queue: its check run (a workflow job's has
 * its run) or its status's address. Kept with the event, since the queued merge is dropped as it leaves.
 */
type QueueCheck = {
  readonly context: string;
  /** Nothing had reported it there at all, as when its workflow doesn't run for the queue. */
  readonly unreported?: true;
  readonly checkId: number | null;
  readonly runId: number | null;
  readonly url: string | null;
};

type QueueRemoval =
  | "UNKNOWN_REMOVAL_REASON"
  | "MANUAL"
  | "MERGE_CONFLICT"
  | "CI_FAILURE"
  | "CI_TIMEOUT"
  | "ALREADY_MERGED"
  | "QUEUE_CLEARED"
  | "BRANCH_PROTECTIONS";

/**
 * A cross-reference's source as the page shows it. One here is read in the same object (title,
 * whether it's a pull, state, draft, mergedAt). One in another repository carries which it is, its
 * other fields null: a front shows it only where its one named read (`POST /reads/named`) finds it for
 * the viewer, with the title it has now. So a deleted one shows nowhere.
 */
interface IssueSource {
  readonly repoId: number;
  readonly number: number;
  readonly title: string | null;
  readonly isPull: boolean | null;
  /** Who opened it; null for one in another repository, or one the caller may not read. */
  readonly author: Repo.AccountId | null;
  readonly state: IssueState | null;
  readonly draft: boolean | null;
  readonly mergedAt: Repo.Millis | null;
  /** When it was closed; null while open, or when it's another repository's. */
  readonly closedAt: Repo.Millis | null;
  /**
   * The sentence that names this one, as a source here says it now: null once it no longer does, and
   * for a source in another repository, where it's read.
   */
  readonly sentence: string | null;
}

interface IssueEventVal {
  readonly eventId: number;
  readonly issue: number;
  readonly actor: Repo.Author | null;
  readonly at: Repo.Millis;
  readonly data: IssueEventData;
  /** A cross-referenced event's source, read with the event; null for every other event. */
  readonly source: IssueSource | null;
}

/**
 * One entry of the timeline, in time order: a comment or an event. A submitted review is a
 * `reviewed` event naming it, so the whole timeline lives in this aspect's tables and an offset into
 * it is stable; the pull page reads the reviews in its window by id.
 */
type IssueTimelineItem =
  | { readonly kind: "comment"; readonly comment: CommentVal }
  | { readonly kind: "event"; readonly event: IssueEventVal };

/** How many items a timeline window's head, tail and middle slice hold. */
const TIMELINE_HEAD = 20;
const TIMELINE_TAIL = 20;
const TIMELINE_SLICE = 50;
/**
 * The most a timeline read carries in comment bodies and event facts, in characters: a window, or
 * a page of /timeline. 90 bodies at GitHub's 65,536 each would be 5.9 M; this keeps the issue page
 * (and the pull page, beside its threads' own MAX_THREAD_BYTES) a few MiB whatever is written.
 */
const TIMELINE_BYTES = 4 * 1024 * 1024;

/**
 * A place in an issue's timeline: just after the item with key (at, kind, id), which has `offset`
 * items before it and itself (so `offset` is where the next item sits). Reads resume from the key,
 * an index seek wherever it is; the offset only says where that is, for a page's counts. On the
 * wire it's `<at>.<c|e>.<id>.<offset>`, a window's or page's `next`.
 */
interface IssueTimelineCursor {
  readonly at: number;
  readonly kind: "comment" | "event";
  readonly id: number;
  readonly offset: number;
}

/** A cursor read back from its wire form; undefined when it isn't one. */
function parseTimelineCursor(text: string): IssueTimelineCursor | undefined {
  const m = /^(\d{1,16})\.([ce])\.(\d{1,16})\.(\d{1,16})$/.exec(text);
  if (m === null) return undefined;
  return {
    at: Number(m[1]),
    kind: m[2] === "c" ? "comment" : "event",
    id: Number(m[3]),
    offset: Number(m[4]),
  };
}

/**
 * A page's view of a long timeline: its head, its tail, and optionally a middle
 * slice (Load more). Offsets count items from the start, in time order; `head` holds items
 * [0, head.length), `tail` items [tailFrom, total), and they never overlap.
 */
interface IssueTimelineWindow {
  readonly total: number;
  readonly head: readonly IssueTimelineItem[];
  /** Where a slice after the head starts (`timelineAfter`); null when the head reaches the tail. */
  readonly headNext: string | null;
  /** null unless the read asked for a slice (`timelineAfter`, or `timelineFrom`). */
  readonly middle: {
    readonly from: number;
    readonly items: readonly IssueTimelineItem[];
    /** Where the next slice starts; null when this one reaches the tail. */
    readonly next: string | null;
  } | null;
  readonly tailFrom: number;
  readonly tail: readonly IssueTimelineItem[];
}

/** The most a page counts of what's new to its reader: past it, "500+". */
const FRESH_MOST = 500;

/**
 * What others have written on an issue since the place its reader left off (`since`), at most FRESH_MOST of
 * each: comments, and reviews on a pull request. `firstAt`: when the first of them was written.
 */
interface IssueFresh {
  readonly comments: number;
  readonly reviews: number;
  readonly firstAt: number;
}

/** What a caller may do on an issue or pull page, and if not, why (the page's disabled controls). */
type IssueViewerAction =
  | "comment"
  | "edit"
  | "close"
  | "triage"
  | "lock"
  | "pin"
  | "react";

interface IssueAllowance {
  readonly allowed: boolean;
  /** Why not, in a sentence the page shows; null when allowed. */
  readonly reason: string | null;
  /** What would let them, if anything ("Sign in to comment."). */
  readonly hint: string | null;
}

/** A reaction the caller left on something a page carries. */
interface IssueReacted {
  readonly subject: IssueReactionSubject;
  readonly subjectId: number;
  readonly content: IssueReaction;
}

interface IssueViewer {
  /** null for an anonymous caller. */
  readonly account: Repo.AccountId | null;
  readonly role: Role | null;
  readonly can: Readonly<Record<IssueViewerAction, IssueAllowance>>;
  /** The caller's own reactions on the issue (none for an anonymous caller). */
  readonly reactions: readonly IssueReaction[];
  /** The caller's own reactions on the comments this page carries, so a second press takes one back. */
  readonly reacted?: readonly IssueReacted[];
  /**
   * The caller's subscription to it, as `GET /issues/:n/subscription` answers it: subscribed or
   * not, and what subscribed it; null for an anonymous caller or one who never was.
   */
  readonly subscription: Subscription | null;
  /**
   * The agents a comment by the caller that names nobody has look now, and those assigned here that it leaves for
   * their next turn: the rule itself (issues-ops.ts hearUnnamed), so the line under the box can't promise otherwise.
   * `asked`: the agents waiting here for the caller's answer, which look now whomever the comment names. One of them
   * may be in `now` too, and never in `waits`.
   */
  readonly hears?: {
    readonly now: readonly Repo.AccountId[];
    readonly waits: readonly Repo.AccountId[];
    readonly asked: readonly Repo.AccountId[];
  };
}

/** A picker's first page and how many there are in all (filter with the list route's `q`). */
interface IssuePicker<T> {
  readonly items: readonly T[];
  readonly total: number;
}

/** GET /issues/:n/page: everything the issue page reads, in one call. */
/** A pinned comment, and the timeline cursor just before it: a page opened there shows it in its place. */
interface IssuePinned {
  readonly comment: CommentVal;
  readonly before: string;
  /** How many comments were written after it: what a reader has left to read to know that it still holds. */
  readonly after: number;
}

interface IssuePageRead {
  readonly issue: IssueVal;
  readonly viewer: IssueViewer;
  readonly timeline: IssueTimelineWindow;
  /** What's new since `since`; null when nothing is, or it wasn't asked. */
  readonly fresh: IssueFresh | null;
  /** Its pinned comments, oldest first: at most MAX_PINNED. */
  readonly pinned: readonly IssuePinned[];
  /** The label and milestone pickers (assignee candidates are the Tenant's collaborators). */
  readonly labels: IssuePicker<LabelVal>;
  readonly milestones: IssuePicker<MilestoneVal>;
  /** The owner's issue types that can be set, oldest first: [] for a person's repository. */
  readonly types: readonly IssueTypeVal[];
  /** What blocks it and what it blocks, at most MAX_DEPENDENCIES each. */
  readonly dependencies: IssueDependencies;
  /** Those of its assignees that are agents and have been quiet here for days. */
  readonly quiet: readonly Acted.Quiet[];
}

/**
 * GET /issues/:n/lists: the triage pickers narrowed by `q`, with what the issue has picked now.
 * Assignee candidates aren't here: who may be assigned is the Tenant's (its collaborators).
 */
interface IssueLists {
  readonly labels: IssuePicker<LabelVal>;
  readonly milestones: IssuePicker<MilestoneVal>;
  readonly picked: {
    readonly labels: readonly string[];
    readonly milestone: number | null;
    readonly assignees: readonly Repo.AccountId[];
  };
}

/** A page of a subject's reactions, oldest first; with `content`, only that one's. */
interface IssueReactionsQuery extends Repo.PageParams {
  readonly content?: IssueReaction | undefined;
}

/** GET /issues/:n/page's parameters. */
interface IssuePageParams {
  /** A middle slice of the timeline from this cursor (a window's `headNext` or a slice's `next`). */
  readonly timelineAfter?: string | undefined;
  /**
   * A middle slice from this offset: reads walk the offset, so a deep one costs the issue's length.
   * Kept while the pages move to `timelineAfter`; it goes after.
   */
  readonly timelineFrom?: number | undefined;
  /**
   * When the reader left off, ms: the read says what others wrote after it (`fresh`), and, unless another slice
   * is asked for, its middle slice starts at the first of it where that isn't in the head or the tail.
   */
  readonly since?: number | undefined;
}

/** How many numbers one link-facts read takes: a page's bodies' `#n` candidates. */
const MAX_LINK_NUMBERS = 2000;

/** How many issues one texts read takes: a page of a Project's items. */
const MAX_TEXTS = 100;

/** GET /issues/texts: the text of each asked for that's here, for a page that shows several. */
interface IssueTexts {
  readonly texts: readonly { readonly number: number; readonly body: string }[];
}

/** How many issues and comments one reactors read takes: a page of them. */
const MAX_REACTED = 100;

/** How many people one reactors read may be asked for one reaction, over all it's asked of. */
const MAX_REACTORS = 1000;

/** How many people one reactors read names in all, over every reaction: what one read of names takes. */
const MAX_REACTORS_NAMED = 2000;

/** What a reactors read asks: who reacted to each issue and comment, `most` people a reaction (0: the caller's own alone). */
interface IssueReactorsAsk {
  readonly issues: readonly number[];
  readonly comments: readonly number[];
  readonly most: number;
}

/** Who left one reaction on one thing: the first of them, in the order they reacted. */
interface IssueReactorsVal extends IssueReacted {
  readonly people: readonly {
    readonly account: Repo.AccountId;
    readonly at: Repo.Millis;
  }[];
}

/**
 * GET /issues/reactors: who reacted to a page's issues and comments, each reaction that has any
 * (MAX_REACTORS_NAMED people in all, so fewer than were asked on a busy page), and which of them are the caller's own.
 */
interface IssueReactors {
  readonly items: readonly IssueReactorsVal[];
  readonly mine: readonly IssueReacted[];
}

/**
 * GET /issues/link-facts: which of a page's `#n` references exist here, and which are pull
 * requests, so a body's autolinks render in one read (with the directory's and the engine's).
 */
interface IssueLinkFacts {
  readonly issues: readonly {
    readonly number: number;
    readonly pull: boolean;
  }[];
}

/** Open and closed counts under a list's other filters: a list page's tabs. */
interface IssueCounts {
  readonly open: number;
  readonly closed: number;
  /**
   * Which of them are at least that many: counted among that state's newest LIST_WALK alone, under a
   * filter that more than LIST_WALK match. Absent when both are exact.
   */
  readonly atLeast?: readonly IssueState[];
}

/**
 * A list answer: a page, and the tab counts under the same filters but state. A page may be short, or
 * empty, with a `next`: it looked through LIST_WALK for what matches, and there's more to look through.
 */
interface IssueList<T> extends Repo.Page<T> {
  readonly counts: IssueCounts;
}

/** GET /issues's answer. */
interface IssueListed extends IssueList<IssueVal> {
  /** The agents among its assignees that have been quiet here for days. */
  readonly quiet: readonly Acted.Quiet[];
}

/** POST …/versions/:v/restore: which prior version to bring back. */
interface IssueRestore {
  readonly thingId: string;
  readonly version: number;
}

/** Where a page of reactions resumes: after the reaction left at `at` by `account` with `content`. */
interface ReactionCursor {
  readonly at: number;
  readonly account: number;
  readonly content: string;
}

/**
 * What subscribed an account to an issue: the first thing it did, or its own watch (`manual`).
 * `review` is a pull request's reviewer: asked for a review, or giving one, as on GitHub.
 */
type SubscribedBy =
  | "author"
  | "comment"
  | "assign"
  | "mention"
  | "review"
  | "status"
  | "manual";
const SUBSCRIBED_BY: readonly SubscribedBy[] = [
  "author",
  "comment",
  "assign",
  "mention",
  "review",
  "status",
  "manual",
];

/** An account's subscription to an issue or pull request; `subscribed` false: it unsubscribed. */
interface Subscription {
  readonly number: number;
  readonly subscribed: boolean;
  readonly reason: SubscribedBy;
  readonly at: number;
}

/** GET /issues/finished: at most this many. */
const MAX_FINISHED = 20;

/**
 * Something an agent finished here: a pull request it brought that was merged, or an issue it closed as
 * completed. What's known of how, and no more: `commitOid` and `pull` only where one closed it, and `words`
 * only where whoever closed it said something then.
 */
interface FinishedItem {
  readonly isPull: boolean;
  readonly number: number;
  readonly title: string;
  /** The agent: a pull request's author, or whoever closed the issue. */
  readonly by: Repo.AccountId;
  readonly at: Repo.Millis;
  /** The start of what it wrote as it closed the issue, in Markdown. */
  readonly words: string | null;
  /** The commit or the pull request that closed the issue. */
  readonly commitOid: Repo.Oid | null;
  readonly pull: number | null;
  /** Whose work it was, where that isn't `by`: an issue it closed by hand that was assigned to someone else. */
  readonly for: Repo.AccountId | null;
  /** An issue whose type is Bug, closed as completed: fixed, so its title never reads as broken now. */
  readonly fixed: boolean;
}

/** GET /issues/finished: what agents finished, newest first. */
interface Finished {
  readonly items: readonly FinishedItem[];
}

/** GET /issues/similar: possible duplicates, the most alike first. */
interface Similar extends Repo.Withheld {
  readonly items: readonly {
    readonly number: number;
    readonly title: string;
    readonly isPull: boolean;
  }[];
}

/** A Markdown issue template (`.github/ISSUE_TEMPLATE/<file>`): what it starts an issue with. */
/** What every field of an issue form that's filled in has. */
interface IssueFormAsked {
  /** Its name in the form: its id, or its label made into one. Unique there. */
  readonly key: string;
  /** What a link names it by (`?<id>=`); null where the form gives it none. */
  readonly id: string | null;
  /** Its question, on one line: the issue's heading over its answer. */
  readonly label: string;
  /** Markdown; "" for none. */
  readonly description: string;
  readonly required: boolean;
}

/** One field of a YAML issue form (issue-forms.ts), in the form's order. */
type IssueFormField =
  /** Text shown in the form, and left out of the issue. Markdown. */
  | { readonly type: "markdown"; readonly text: string }
  | (IssueFormAsked & {
      readonly type: "input" | "textarea";
      readonly placeholder: string;
      /** What it starts with; "" for nothing. */
      readonly value: string;
      /** The fewest characters an answer has; 0 for any. */
      readonly minLength: number;
      /** The language a textarea's answer is written as code in; "" for Markdown. */
      readonly render: string;
    })
  | (IssueFormAsked & { readonly type: "upload" })
  | (IssueFormAsked & {
      readonly type: "dropdown";
      readonly options: readonly string[];
      readonly multiple: boolean;
      /** The option chosen to begin with, from 0; null for none. */
      readonly chosen: number | null;
    })
  | (IssueFormAsked & {
      readonly type: "checkboxes";
      /** Each label is Markdown. */
      readonly options: readonly {
        readonly label: string;
        readonly required: boolean;
      }[];
    });

/** The most Projects one form adds its issues to: each is a write of its own (New issue's MAX_ADDED_TO). */
const MAX_TEMPLATE_PROJECTS = 5;

interface IssueTemplate {
  /** Its file's name in the folder, as `?template=` names it. */
  readonly file: string;
  readonly name: string;
  readonly about: string;
  /** The title it starts with; "" for none. */
  readonly title: string;
  readonly labels: readonly string[];
  readonly assignees: readonly string[];
  /** The issue type it asks for, by name; null for none. */
  readonly type: string | null;
  /** The Projects a YAML form adds its issues to, each as `owner/number`, at most MAX_TEMPLATE_PROJECTS. */
  readonly projects: readonly string[];
  /** The text it starts with, after its front matter; "" for a YAML form, whose fields make the text. */
  readonly body: string;
  /** A YAML form's fields; null for a Markdown template. */
  readonly form: {
    /** The file's blob: another once the form is changed. */
    readonly version: string;
    readonly fields: readonly IssueFormField[];
  } | null;
}

/** A link the chooser offers in place of an issue (config.yml `contact_links`). */
interface IssueContactLink {
  readonly name: string;
  readonly url: string;
  readonly about: string;
}

/**
 * GET /issues/templates: what the New issue page offers, read at the default branch's tip. `single` is
 * a lone ISSUE_TEMPLATE.md (the older form), used when the folder offers none. `wrong` names each file
 * left out and why.
 */
interface IssueTemplates {
  readonly commit: string | null;
  readonly templates: readonly IssueTemplate[];
  readonly single: { readonly file: string; readonly body: string } | null;
  /** config.yml's `blank_issues_enabled`: true unless it says false. */
  readonly blank: boolean;
  readonly links: readonly IssueContactLink[];
  readonly wrong: readonly { readonly file: string; readonly why: string }[];
  /** The folder held more than was looked through. */
  readonly more: boolean;
  /** What the template asked about (`?sets=`) would set here; absent when none was, or it isn't one. */
  readonly sets?: IssueTemplateSets | undefined;
}

/** What of a template's labels, assignees and type is here to be set: the rest is left out. */
interface IssueTemplateSets {
  readonly labels: readonly string[];
  /** The logins that may be assigned here, as the template writes them. */
  readonly assignees: readonly string[];
  readonly type: string | null;
}

/**
 * The labels or milestones deleted and still kept (the restore window), newest deleted first, for
 * who may restore them: `more` when there are more past `items`.
 */
interface Restorable<T> {
  readonly items: readonly (T & { readonly deletedAt: Repo.Millis })[];
  readonly more: boolean;
}

/** A deleted issue (githost#551): who deleted it, when, and until when an admin may restore it. */
interface IssueDeleted {
  readonly number: number;
  readonly deletedAt: number;
  readonly deletedBy: number;
  /** Until when an admin may restore it; null once it's purged, or being purged. */
  readonly restorableUntil: number | null;
  readonly purged: boolean;
}

/** `GET /issues/:number/still-assigned`: how it stands for an agent whose start waited. */
interface IssueStanding {
  /** Open, and still assigned to that agent. */
  readonly stands: boolean;
  readonly open: boolean;
  /** When it was closed, ms; null while it's open, and for one that's gone. */
  readonly closedAt: number | null;
}

export type {
  Restorable,
  IssueDeleted as Deleted,
  IssueTexts as Texts,
  IssueReactors as Reactors,
  IssueReactorsAsk as ReactorsAsk,
  IssueReactorsVal as ReactorsVal,
  IssueTemplate as Template,
  IssueTemplates as Templates,
  IssueTemplateSets as TemplateSets,
  IssueFromTemplate as FromTemplate,
  IssueFormField as FormField,
  IssueContactLink as ContactLink,
  Finished,
  FinishedItem,
  Similar,
  MentionHeard,
  SubscribedBy,
  Subscription,
  ReachChoice,
  ReachChoices,
  ReachMark,
  ReactionCursor,
  IssueReaction as Reaction,
  IssueReactionCounts as ReactionCounts,
  IssueReactionSubject as ReactionSubject,
  IssueReacted as Reacted,
  IssueReactionVal as ReactionVal,
  IssueReactionMade as ReactionMade,
  IssueState as State,
  IssueStateReason as StateReason,
  IssueLockReason as LockReason,
  IssueAuthorRelation as AuthorRelation,
  IssueNumberKind as NumberKind,
  IssueActing as Acting,
  IssueActingFacts as ActingFacts,
  IssueRef as Ref,
  IssueDef as Def,
  IssueVal as Val,
  Labeled,
  IssueSubIssues as SubIssues,
  IssueDependencyCounts as DependencyCounts,
  IssueDependency as Dependency,
  IssueDependencies as Dependencies,
  BlockedByChange,
  IssueTypeVal as TypeVal,
  IssueTypeRef as TypeRef,
  IssueHead as Head,
  IssueFamily as Family,
  IssueAsked as Asked,
  IssueClosing as Closing,
  IssueRenamed as Renamed,
  IssueRequest as Request,
  IssueClosingPull as ClosingPull,
  SubIssueAdd,
  SubIssueMove,
  SubIssueKey,
  SubIssuePage,
  ParentElsewhereTake,
  SubIssueElsewhereAdd,
  DependencySide,
  DependencyElsewhereAdd,
  DependencyTell,
  DependencyPage,
  IssueElsewhere as Elsewhere,
  IssueDependencyElsewhere as DependencyElsewhere,
  IssueCreate as Create,
  IssuePatch as Patch,
  IssuePromotion as Promotion,
  IssuePromoted as Promoted,
  IssueLock as Lock,
  IssueQuery as Query,
  CommentRef,
  CommentDef,
  CommentVal,
  CommentPin,
  LastEdit,
  LabelRef,
  LabelDef,
  LabelVal,
  LabelSave,
  MilestoneRef,
  MilestoneDef,
  MilestoneVal,
  MilestoneSave,
  IssueEventData as EventData,
  ApprovalsMoved,
  IssueEventName as EventName,
  IssueEventVal as EventVal,
  IssueSource as Source,
  IssueHandedFrom as HandedFrom,
  IssueStoppedAgent as StoppedAgent,
  IssueBypass as Bypass,
  QueueCheck,
  QueueRemoval,
  IssueTimelineItem as TimelineItem,
  IssueTimelineCursor as TimelineCursor,
  IssueTimelineWindow as TimelineWindow,
  IssueViewerAction as ViewerAction,
  IssueAllowance as Allowance,
  IssueViewer as Viewer,
  IssuePicker as Picker,
  IssueFresh as Fresh,
  IssuePinned as Pinned,
  IssuePageRead as PageRead,
  IssueLists as Lists,
  IssuePageParams as PageParams,
  IssueReactionsQuery as ReactionsQuery,
  IssueCounts as Counts,
  IssueList as List,
  IssueListed as Listed,
  IssueLinkFacts as LinkFacts,
  IssueRestore as Restore,
  IssueStanding as Standing,
};
export {
  WRITERS,
  SUBSCRIBED_BY,
  NOBODY,
  MAX_ASSIGNEES,
  MAX_TEMPLATE_PROJECTS,
  MAX_BODY,
  MAX_ITEM,
  MAX_FINISHED,
  MAX_LABELS,
  MAX_LABEL_NAME,
  MAX_LINK_NUMBERS,
  MAX_TEXTS,
  MAX_REACTED,
  MAX_REACTORS,
  MAX_REACTORS_NAMED,
  MAX_SUB_DEPTH,
  TYPES_HELD_MS,
  MAX_SUB_ISSUES,
  MAX_DEPENDENCIES,
  MAX_LOOP_WALK,
  NO_DEPENDENCIES,
  MAX_TITLE,
  MAX_ASKED_TEXT,
  FRESH_MOST,
  MAX_PINNED,
  REACTIONS,
  SIMILAR_MAX,
  SIMILAR_READ,
  TIMELINE_BYTES,
  parseTimelineCursor,
  TIMELINE_HEAD,
  TIMELINE_SLICE,
  TIMELINE_TAIL,
};
