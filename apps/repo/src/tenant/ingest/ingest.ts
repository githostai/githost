// The ingest aspect's contract: the ordered streams a Tenant is delivered (program
// projects/architecture/events.md, step 2). A sender (a Repo, or an Account) posts its events in
// seq order with `POST /replication/deliver`. The Tenant applies a batch in one transaction and
// answers how far it has applied, or where to resend from when the batch doesn't follow on. The
// sender's retention never prunes an event the Tenant hasn't acked.

import type * as SavedNames from "../../saved-names/saved-names.ts";
import type * as Audit from "@githost/lib/audit";
import type { Cause } from "@githost/lib/causes";
import type { Excerpt } from "../../events/excerpt.ts";
import type * as DefaultChecks from "../../default-checks/default-checks.ts";
import type * as Directory from "../directory/directory.ts";
import type * as Listing from "../listing/listing.ts";
import type { Given } from "@githost/lib/agent-roles";
import type * as Outcomes from "../outcomes/outcomes.ts";
import type * as Reach from "../reach/reach.ts";
import type * as Reviews from "../reviews/reviews.ts";
import type * as Spent from "../spent/spent.ts";
import type * as Usage from "../usage/usage.ts";
import type * as WikiText from "../wiki-text/wiki-text.ts";
import { MAX_DELIVER_EVENTS } from "../tenant-routes.ts";

/** Whose stream: a repository's, or an account's (a person, an org, or an agent the owner owns). */
type StreamKind = "repo" | "account";

interface StreamRef {
  readonly kind: StreamKind;
  /** The repository's or the account's id. */
  readonly id: number;
  /**
   * Which run of the stream this is: a repository's transfer generation, or when an account's stream
   * last started over, in ms (auth's start-over-ops.ts). Absent: 0. A newer one restarts the stream
   * here at seq 1, and an older one is answered 410 `stream-superseded`. An
   * account's newer one whose grant is no newer than the one held is answered 409 `grant-held`.
   */
  readonly epoch?: number | undefined;
}

/** Every event's envelope: its place in its stream, and when it happened (ms). */
interface StreamEventBase {
  readonly seq: number;
  readonly at: number;
}

// Account's facts (created, renamed, profile,
// deleted, plan, revoked, retired, grant; keyed by id).

interface AccountCreatedEvent extends StreamEventBase {
  readonly type: "account/created";
  readonly accountId: number;
  readonly login: string;
  readonly kind: Directory.AccountKind;
  /** An agent's owner (a person or an org); null for a person or an org. */
  readonly ownerId: number | null;
  readonly name: string;
  /**
   * When it was made, where that isn't the event's own time: a restore's (the backup's), or a
   * placeholder's identity. Absent: `at`.
   */
  readonly createdAt?: number | undefined;
}

interface AccountRenamedEvent extends StreamEventBase {
  readonly type: "account/renamed";
  readonly accountId: number;
  readonly login: string;
}

interface AccountProfileEvent extends StreamEventBase {
  readonly type: "account/profile";
  readonly accountId: number;
  readonly name: string;
}

interface AccountDeletedEvent extends StreamEventBase {
  readonly type: "account/deleted";
  readonly accountId: number;
}

/** The payer's plan. Account delivers it synchronously, so a change is in force when its request returns. */
interface AccountPlanEvent extends StreamEventBase {
  readonly type: "account/plan";
  readonly accountId: number;
  /** The plan it was given; null: none, so the default. The Tenant works its limits out from it. */
  readonly assigned: string | null;
}

/**
 * The most repositories the account may own on this instance, whatever its plan
 * (docs/using/limits.md): the default, or what a site administrator raised it to. Account sends it
 * when a raise changes it; a Tenant that never had one holds UsageOps.MAX_REPOSITORIES.
 */
interface AccountCapsEvent extends StreamEventBase {
  readonly type: "account/caps";
  readonly accountId: number;
  readonly repositories: number;
}

/**
 * An organization an owner deleted (githost/githost#362), or restored (`deletion` null), at its own
 * Tenant: while it holds, the Tenant answers nobody but githost's own objects, admits no CI, and
 * search forgets its repositories. Another Tenant ignores it.
 */
interface AccountDeletionEvent extends StreamEventBase {
  readonly type: "account/deletion";
  readonly accountId: number;
  readonly deletion: {
    readonly at: number;
    readonly by: number;
    readonly until: number;
  } | null;
}

/** An agent's credentials revoked. Applied as a no-op (a restore gives back what it held), never refused. */
interface AccountRevokedEvent extends StreamEventBase {
  readonly type: "account/revoked";
  readonly accountId: number;
}

/**
 * An agent retired (retire's hand-back follows). Its home's members, teams and lists of agents at work
 * lose it, no list names it as its maker's, and its home tells the other organizations it's in; never
 * refused.
 */
interface AccountRetiredEvent extends StreamEventBase {
  readonly type: "account/retired";
  readonly accountId: number;
  /** Who retired it; null or absent where nobody did, as with its organization's end. */
  readonly by?: number | null | undefined;
}

/**
 * Whether an agent may act, with its version: delivered to its home Tenant at its construction (version 0)
 * and on the same call as every change. Everything that takes something away (an agent token revoked, the
 * agent stopped, revoked or retired) bumps the version, so a seal with an older one is refused on the next
 * request (401 grant-stale). What it may do where is its roles' to say.
 */
interface AccountStandingEvent extends StreamEventBase {
  readonly type: "account/standing";
  /** The agent. */
  readonly accountId: number;
  readonly version: number;
  /**
   * "ended" while it's revoked or retired. "denied" when the event is off its shape: its version is still
   * kept, so the agent is refused (no-grant) rather than left able to act (fail closed).
   */
  readonly state: Reach.AgentState;
  /** Its stop, while one stands (auth's src/stop/). */
  readonly stopped: Reach.AgentStop | null;
  /** What it's given here as it's made, on its first alone; null: nothing. */
  readonly given: Given | null;
}

/**
 * An agent's chain, as auth's tree has it (its creator first, up to its person): at creation, and
 * whenever a creator's retirement moves it up. Its home keeps it, so who may read the agent's pages
 * (and how its chain caps the roles they show) is the home's own record, never a caller's word.
 * "unreadable" when it's off its shape or past Reach.MAX_CHAIN: kept as no chain, so only the agent
 * and the home's owners read (fail closed).
 */
interface AccountChainEvent extends StreamEventBase {
  readonly type: "account/chain";
  /** The agent. */
  readonly accountId: number;
  readonly chain: readonly number[] | "unreadable";
}

/**
 * An agent's run as its compact state says, recorded where that state changes (auth's recompact),
 * and what its live session is on: the listing row's run (docs/contributing/agents.md#the-row-every-list-reads), and the timeline's.
 */
interface AccountRunEvent extends StreamEventBase {
  readonly type: "account/run";
  /** The agent. */
  readonly accountId: number;
  readonly state: Listing.RunState;
  readonly since: number | null;
  readonly session: string | null;
  /** Since when its running session has been between turns, as Listing.Run's `resting`; null otherwise. */
  readonly resting: number | null;
  /** With `resting`, or asleep: what it waits on, as Listing.Run's `rests`; absent where it isn't known. */
  readonly rests?: Listing.Rests | undefined;
  /** Why its run isn't working, as Listing.Run's `cause`; null for nothing, or nothing named. */
  readonly cause: Cause | null;
  /** With `none`: its newest ended session, as Listing.Run's `last`; null otherwise. */
  readonly last: string | null;
  /** The one that ended went with its codespace, or was called off, before a conversation began in it; absent where one did, or not told. */
  readonly unbegun?: true | undefined;
  /** Whom its live session's rest says it can't go on without (`send`'s asks), by account id; null for nobody. */
  readonly asks: number | null;
  /** Since when it has asked; null with `asks`. */
  readonly asksAt: number | null;
  /**
   * What it asked on (message, mention, review…), and where: a repository and `issue/12` or `pull/7`. A question
   * Claude Code has open in its session is on `session`, a `question` (githost#760). Null with `asks`.
   */
  readonly asksOn: string | null;
  readonly asksRepo: number | null;
  readonly asksThing: string | null;
  /**
   * The machine a start held on its person waits on (asksOn "codespace" or "computer", asksThing its
   * reason): its name, for the link, and the name it shows. Null otherwise.
   */
  readonly asksMachine: string | null;
  readonly asksMachineName: string | null;
  /** That start waits however long it takes; absent where it ends by itself after a while (githost/githost#1156). */
  readonly asksLasts?: true | undefined;
  /** With `asksLasts`: how what that person asked for begins, in their own words; absent where they asked in none. */
  readonly asksWords?: string | undefined;
  /** Whom it asked, and since when they've written back; `asks` is null while they say so. Null otherwise. */
  readonly answered: number | null;
  readonly answeredAt: number | null;
  /** Whether its last turn's end said it waits on something, or whether that isn't known. */
  readonly waits: boolean;
  /**
   * What its live session is on (`owner/name#12`, or its words in quotes), or null. With none, and a start that waits for a
   * way to run: the issue it was started on, and never what it was asked in words (githost#1194).
   */
  readonly goal: string | null;
  /** What stopped it that nobody chose, or null. */
  readonly stopped: AgentStopped | null;
  /** The computer it sleeps on for being offline and nothing else: it waits, so nothing `stopped` it. */
  readonly offline: AgentOffline | null;
  /** What githost tries again by itself; absent where it isn't, or in an event from before this was told. */
  readonly trying?: Listing.Trying | undefined;
  /** The window it's asleep in, on somebody's own computer; absent where it isn't, or in an event from before this was told. */
  readonly window?: Listing.WindowKept | undefined;
}

/**
 * Claude answered an agent's first turn since its session started or woke: a limit on that sign-in that others of the
 * account's sleep on may have lifted (githost#1049). A moment, once each time it comes up.
 */
interface AccountAnsweredEvent extends StreamEventBase {
  readonly type: "account/answered";
  /** The agent. */
  readonly accountId: number;
  /** Whose Claude sign-in it's on, as a limit's `stopped.about` says it. */
  readonly about: AgentStopped["about"];
  /** The reset it had slept on until it came up, where that hadn't passed; null: it wasn't waiting for one. */
  readonly waited: number | null;
  /** When Claude answered, ms: told late, it's older than the event. */
  readonly answeredAt: number;
}

/** A computer that's offline, whose, by name, and since when: the agent asleep on it goes on when it's back. */
interface AgentOffline {
  /** Whose it is, by account id: a person's, or an organization's. Null in one said before that was told. */
  readonly account: number | null;
  readonly computer: string;
  readonly since: number;
}

/** What stopped an agent that nobody chose: auth decides it (session/ending.ts's causes). */
interface AgentStopped {
  readonly cause: string;
  /** The one thing that would put it right: an account (an agent or its owner), or a machine. */
  readonly about:
    | { readonly kind: "account"; readonly id: string }
    /** `of` is whose the machine is, by account id; null in one said before that was told. */
    | {
        readonly kind: "runner";
        readonly id: string;
        readonly of: number | null;
      };
  readonly since: number;
  /** When githost starts it again by itself, when that's known. */
  readonly until: number | null;
}

/**
 * An agent's spend (micro-dollars): on every budget crossing at once (spent, funded, set), and spend
 * alone at most every 5 minutes, its last included (auth's budget aspect). The listing row's spend.
 */
interface AccountSpendEvent extends StreamEventBase {
  readonly type: "account/spend";
  /** The agent. */
  readonly accountId: number;
  readonly spent: number;
  /** Null: no budget of its own (unlimited). */
  readonly budget: number | null;
  readonly allotted: number;
  readonly exhaustedAt: number | null;
  /**
   * What the agent itself spent, wherever charged, as a running total.
   */
  readonly own: number;
  /** When that total began; null: nothing spent since. */
  readonly ownSince: number | null;
  /** When it last used Claude, however late that's told; absent where its account doesn't know. */
  readonly usedAt?: number | undefined;
  /**
   * What it spent since it last told, by what for, the most first: an issue's `owner/name#12`, a goal's
   * words in double quotes, "" for no goal, or Spent.UNNAMED.
   */
  readonly on: readonly Spent.On[];
}

/**
 * The model and effort chosen for an agent and the most it may choose (auth, where either changes):
 * null where nobody chose. The listing row's copy; its own Account decides.
 */
interface AccountModelEvent extends StreamEventBase {
  readonly type: "account/model";
  /** The agent. */
  readonly accountId: number;
  readonly model: string | null;
  readonly effort: string | null;
  readonly modelsAllowed: readonly string[] | null;
  readonly effortMax: string | null;
}

/**
 * The goal an agent has, as it stands: told where it's set, claimed, called, or goes idle or back to
 * work (auth's goal aspect). The listing row's copy; its own Account decides.
 */
interface AccountGoalEvent extends StreamEventBase {
  readonly type: "account/goal";
  /** The agent. */
  readonly accountId: number;
  readonly state: Listing.GoalState;
  /** Its first line, cut to what a list has room for. */
  readonly sentence: string;
  /** All of it, for search (githost#1127); left out in a fact told before it was carried. */
  readonly words?: string | undefined;
  readonly setBy: number;
  readonly setAt: number;
  readonly claim: Listing.GoalClaim | null;
  readonly lastCall: Listing.GoalCall | null;
  /** The goal's version; null in a fact told before it was carried. */
  readonly version: number | null;
  /** The session under way that hasn't read it (Listing.Goal); left out for none, and in a fact told before it was carried. */
  readonly unreadIn?: string | undefined;
}

/**
 * An agent's machine (program#394: its codespace), as its Account keeps it, told where any of it changes:
 * a start's size and repository, whose Claude login it runs on, and each transition githostd reports
 * (docs/contributing/runners.md). Null: it has no machine. The listing row's copy; its own Account decides.
 */
interface AccountMachineEvent extends StreamEventBase {
  readonly type: "account/machine";
  /** The agent. */
  readonly accountId: number;
  readonly machine: Listing.Machine | null;
}

type AccountEvent =
  | AccountAnsweredEvent
  | AccountMachineEvent
  | AccountGoalEvent
  | AccountModelEvent
  | AccountRunEvent
  | AccountSpendEvent
  | AccountChainEvent
  | AccountCreatedEvent
  | AccountRenamedEvent
  | AccountProfileEvent
  | AccountDeletedEvent
  | AccountDeletionEvent
  | AccountPlanEvent
  | AccountCapsEvent
  | AccountRevokedEvent
  | AccountRetiredEvent
  | AccountStandingEvent;

// A repository's facts (the Repo's stream; the types Tenant applies).

interface RepoCreatedEvent extends StreamEventBase {
  readonly type: "repo/created";
  readonly repoId: number;
  readonly name: string;
  readonly ownerId: number;
  readonly visibility: Directory.Visibility;
  /**
   * When the repository was created, where it isn't the event's own time: a restore re-lists it as
   * itself (its first createdAt), not as a new repository. Absent: the event's `at`.
   */
  readonly createdAt?: number | undefined;
  /**
   * It was restored or recovered: if it was gone from here, the agents that stopped with it are told
   * (repo-stands-actor.ts).
   */
  readonly restored?: true | undefined;
}

/**
 * An owner's agent made the repository: it and its chain's agents become the repository's admins.
 * Sent once, right behind its `repo/created`, in the transaction that makes the repository; never
 * with a restore's or a transfer's, so a role taken away since doesn't come back.
 */
interface RepoMadeEvent extends StreamEventBase {
  readonly type: "repo/made";
  readonly repoId: number;
  /** The agent that made it, then its chain, creator first, up to the person: at most 1 + MAX_CHAIN. */
  readonly makers: readonly number[];
  /** The act that made it, for the audit log's entries of the roles it gives here. */
  readonly cause: Audit.Cause | null;
}

/**
 * The repository was deleted and is in its restore window: it leaves the listing, while its
 * collaborators, team grants, invitations, reviews and feed stay for a restore (`repo/created`
 * re-lists it). `repo/removed` follows at the purge and takes the rest.
 */
interface RepoDeletedEvent extends StreamEventBase {
  readonly type: "repo/deleted";
  readonly repoId: number;
}

interface RepoRenamedEvent extends StreamEventBase {
  readonly type: "repo/renamed";
  readonly repoId: number;
  readonly name: string;
}

interface RepoVisibilityEvent extends StreamEventBase {
  readonly type: "repo/visibility";
  readonly repoId: number;
  readonly visibility: Directory.Visibility;
}

/**
 * Repo's facts about a repository, as they stand after a change: sent with repo/created, after an
 * edit, and after a push. Each replaces the last.
 */
interface RepoFactsEvent extends StreamEventBase {
  readonly type: "repo/facts";
  readonly repoId: number;
  readonly description: string | null;
  /** Its topics (Repo.Val). */
  readonly topics: readonly string[];
  readonly defaultBranch: string | null;
  readonly parentId: number | null;
  readonly updatedAt: number;
  /** The last push to any ref; null before the first. */
  readonly pushedAt: number | null;
  /**
   * What it stores that its payer pays for, and when that last changed (usage-ops told).
   */
  readonly stored: Usage.Stored;
  /** The latest push to a ref that isn't a review ref; null before the first. */
  readonly lastPush: Directory.LastPush | null;
  /** How many refs, leaving out review refs (refs/reviews/*). */
  readonly refs: number;
  /** How many pull requests are open. */
  readonly openPulls: number;
  /**
   * Whether it's archived: its pull requests and issues leave the review lists that span
   * repositories (readReviews' default).
   */
  readonly archived: boolean;
  /**
   * Whether what agents say about it is for everyone who can read it (Repo.Settings): another
   * repository shows a status that names this one only then.
   */
  readonly publicStatuses: boolean;
  /** Whether its wiki is on: a search across wikis leaves one that's off out. */
  readonly hasWiki: boolean;
  /** Whether its issues are on, for its owner's lists. */
  readonly hasIssues: boolean;
  /** Whether it's a template, for its owner's lists. */
  readonly isTemplate: boolean;
}

/** Whether the default branch passes its checks, as it stands after a change. Each replaces the last. */
interface RepoChecksEvent extends StreamEventBase {
  readonly type: "repo/checks";
  readonly repoId: number;
  readonly checks: DefaultChecks.Val;
}

/** Every name a key or a secret is saved under there (saved-names/tell). Each replaces the last. */
interface RepoSavedNamesEvent extends StreamEventBase, SavedNames.Told {
  readonly type: "repo/saved-names";
  readonly repoId: number;
}

/**
 * One of the repository's labels as it stands after a change: created, edited (renamed or
 * recolored), deleted or restored. One event per label, never one per entry carrying it.
 */
interface RepoLabelEvent extends StreamEventBase {
  readonly type: "repo/label";
  readonly repoId: number;
  readonly label: Reviews.Label;
}

/** One of the repository's milestones as it stands after a change, as RepoLabelEvent a label. */
interface RepoMilestoneEvent extends StreamEventBase {
  readonly type: "repo/milestone";
  readonly repoId: number;
  readonly milestone: Reviews.Milestone;
}

/** The repository left this Tenant (deleted, or transferred to another owner, whose Tenant gets `repo/created`). */
interface RepoRemovedEvent extends StreamEventBase {
  readonly type: "repo/removed";
  readonly repoId: number;
  readonly why: "repository-purged" | "repository-transferred";
  /** The act that did it, for the audit log's entries of the access it ends here. */
  readonly cause: Audit.Cause | null;
}

/**
 * A push took back tags of the repository (deleted, or forced elsewhere) that have no event of their
 * own, since a push of many tags records none: the feed's earlier events about its tags leave out
 * their ids for a reader who can't write there.
 */
interface RepoTagsReplacedEvent extends StreamEventBase {
  readonly type: "repo/tags-replaced";
  readonly repoId: number;
}

/**
 * A commit of the repository was removed for good: what its pushes so far were titled goes from the feed and from
 * agents' activity, since any may be that commit's words (feed-titles.ts).
 */
interface RepoTitlesClearedEvent extends StreamEventBase {
  readonly type: "repo/titles-cleared";
  readonly repoId: number;
}

/** Something that happened in a repository, for the feed: its kind and payload are the Repo's. */
interface FeedEvent extends StreamEventBase {
  readonly type: "feed/event";
  readonly repoId: number;
  readonly actorId: number | null;
  /**
   * The acting agent's home (its owner's Tenant, from Repo's actor): its activity is copied there.
   * Null for a person, and for an event with no actor.
   */
  readonly actorHome: number | null;
  readonly kind: string;
  readonly payload: Readonly<Record<string, unknown>>;
  /** Accounts the event names directly (mentioned, assigned, requested), for notify. */
  readonly involved: readonly number[];
  /** What the event is about: every repo event has one. */
  readonly subject: FeedSubject;
  /** An issue's or a pull request's title at the event; null otherwise. */
  readonly title: string | null;
}

/** A feed event's subject: its kind (issue, pull, ref, run…) and its id within the repository. */
interface FeedSubject {
  readonly kind: string;
  readonly id: string;
}

/**
 * A comment's or review's opening words as they stand, after an edit, a delete (then empty) or a
 * restore: they replace those on the feed row that posted it, here and in its author's activity.
 */
interface FeedRewordedEvent extends StreamEventBase {
  readonly type: "feed/reworded";
  readonly repoId: number;
  readonly subject: FeedSubject;
  readonly authorId: number;
  /** The authoring agent's home, where its activity is copied; null for a person. */
  readonly authorHome: number | null;
  readonly excerpt: Excerpt;
}

interface ReviewUpsertEvent extends StreamEventBase {
  readonly type: "review/upsert";
  readonly entry: Reviews.Entry;
  /** Who this event adds to the entry's mentioned and commenters. */
  readonly added: Reviews.PeopleAdded;
  /**
   * What search finds words in besides the title: the body, and the comments oldest first, at most
   * SEARCH_TEXT characters together.
   */
  readonly text: Reviews.Text;
  /**
   * What a closed issue's last comments offer to try, newest first and one an author; empty takes away
   * what it offered, and absent says nothing of it (outcomes-ops.ts offered).
   */
  readonly offers?: readonly Outcomes.Offered[] | undefined;
  /** What an agent did of an issue it closed with neither a commit nor a pull request; absent for any other. */
  readonly did?: Outcomes.Did | undefined;
}

/** The characters of an issue's or pull request's body and comments the Tenant's search indexes. */
const SEARCH_TEXT = 16_000;

/**
 * People an entry has had all along, which its own event doesn't say: a restored repository's
 * (replication-ops.ts retell). Added to those held, as a review/upsert's are, at most MAX_PEOPLE of
 * each an event.
 */
interface ReviewPeopleEvent extends StreamEventBase {
  readonly type: "review/people";
  readonly repoId: number;
  readonly number: number;
  readonly mentioned: readonly number[];
  readonly commenters: readonly number[];
}

/** The most mentioned, and the most commenters, one review/people says. */
const MAX_PEOPLE = 50;

/**
 * What happened, by GitHub's names, for the organization's webhooks (org-hooks): never the content, which the
 * repository gives when a delivery is built. A person's Tenant drops it.
 */
interface RepoHooksEvent extends StreamEventBase {
  readonly type: "repo/hooks";
  readonly repoId: number;
  /** The event's place in the repository's own log, which builds a delivery's body from it. */
  readonly eventSeq: number;
  /** GitHub's events it is: `issues` `labeled`. */
  readonly events: readonly {
    readonly event: string;
    readonly action: string | null;
  }[];
}

/**
 * How a repository's issues stand among their dependencies, where another issue's change moved them:
 * those a closed or reopened issue blocks or is blocked by. At most Reviews.MAX_BLOCKS an event.
 */
interface ReviewBlocksEvent extends StreamEventBase {
  readonly type: "review/blocks";
  readonly repoId: number;
  readonly issues: readonly Reviews.Blocks[];
}

interface ReviewRemovedEvent extends StreamEventBase {
  readonly type: "review/removed";
  readonly repoId: number;
  readonly number: number;
  /** Deleted for good: nothing brings it back. */
  readonly purged: boolean;
}

type RepoEvent =
  | RepoCreatedEvent
  | RepoMadeEvent
  | RepoRenamedEvent
  | RepoVisibilityEvent
  | RepoFactsEvent
  | RepoChecksEvent
  | RepoSavedNamesEvent
  | RepoLabelEvent
  | RepoMilestoneEvent
  | RepoDeletedEvent
  | RepoRemovedEvent
  | RepoTagsReplacedEvent
  | RepoTitlesClearedEvent
  | FeedEvent
  | FeedRewordedEvent
  | ReviewUpsertEvent
  | ReviewPeopleEvent
  | ReviewBlocksEvent
  | RepoHooksEvent
  | ReviewRemovedEvent
  | WikiPageEvent
  | WikiPageRemovedEvent;

/**
 * One page of the repository's wiki as it stands (program#442): what searches across wikis find. The
 * wiki hands its changed pages to its repository, which streams them, so they're in order with the
 * repository's visibility, transfer and removal. `text` is at most WikiPages.WIKI_PAGE_TEXT characters.
 */
interface WikiPageEvent extends StreamEventBase, WikiText.Page {
  readonly type: "wiki/page";
}

/** A page of the repository's wiki that's gone, or moved to another file. */
interface WikiPageRemovedEvent extends StreamEventBase {
  readonly type: "wiki/page-removed";
  readonly repoId: number;
  readonly path: string;
}

/**
 * Every event a Tenant takes. To drop a type, first carry across the items of it that senders still hold
 * (a Repo's stream_held, an Account's StreamEvent): a Tenant stops a stream at a type it doesn't know,
 * since it might take access away, so one left behind holds up everything after it.
 */
type StreamEvent = AccountEvent | RepoEvent;

interface DeliverBody {
  readonly stream: StreamRef;
  /** In seq order, not necessarily contiguous: each past the Tenant's last ack is applied, the rest skipped. */
  readonly events: readonly StreamEvent[];
  /**
   * An agent's newest standing, where a backlog keeps it out of `events`: what it takes away applies now,
   * and the rest in its turn (ingest-ops.ts narrowAhead).
   */
  readonly ahead?: StreamEvent | undefined;
}

/**
 * `acked`: every event up to it is applied, and the sender may prune them. `resendFrom` is no longer
 * answered (a gap in seqs is normal: a Repo's stream numbers items log seq x SLOTS); senders still
 * handle it until it's removed from both ends. An event
 * the Tenant refuses (a contract bug between versions) is recorded and acked past, never retried.
 */
type DeliverAnswer =
  | { readonly acked: number; readonly refused: readonly number[] }
  | { readonly resendFrom: number };

export type {
  AccountAnsweredEvent,
  RepoHooksEvent,
  StreamKind,
  StreamRef,
  StreamEvent,
  AccountEvent,
  AccountGoalEvent,
  AccountRunEvent,
  AccountSpendEvent,
  AgentOffline,
  AgentStopped,
  AccountChainEvent,
  AccountCreatedEvent,
  AccountRenamedEvent,
  AccountProfileEvent,
  AccountDeletedEvent,
  AccountDeletionEvent,
  AccountPlanEvent,
  AccountRevokedEvent,
  AccountRetiredEvent,
  AccountStandingEvent,
  RepoEvent,
  RepoCreatedEvent,
  RepoMadeEvent,
  RepoRenamedEvent,
  RepoVisibilityEvent,
  RepoFactsEvent,
  RepoChecksEvent,
  RepoSavedNamesEvent,
  RepoLabelEvent,
  RepoMilestoneEvent,
  RepoDeletedEvent,
  RepoRemovedEvent,
  RepoTagsReplacedEvent,
  RepoTitlesClearedEvent,
  FeedEvent,
  FeedRewordedEvent,
  FeedSubject as Subject,
  ReviewUpsertEvent,
  ReviewPeopleEvent,
  ReviewRemovedEvent,
  WikiPageEvent,
  WikiPageRemovedEvent,
  DeliverBody,
  DeliverAnswer,
};
export { MAX_DELIVER_EVENTS, MAX_PEOPLE, SEARCH_TEXT };
