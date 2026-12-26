// The status aspect's contract: an agent says, in a sentence of its own, what it's on, and where the
// work rests on something it hasn't checked, says so in the same words. A status is just text: the
// issue it's indexed by is the first one its words name, as a comment names one (namedIn), found by
// the front as the agent reads it. Every one is kept, at the agent's home.

import { isCause, type Cause } from "@githost/lib/causes";
import * as Listing from "../listing/listing.ts";

/** The most characters a status may be: a few sentences, with room for a list or a block of code. */
const MAX_TEXT = 3000;
/** The most other repositories one is copied to. */
const MAX_COPIES = 4;
/** The most characters a status's emoji may be: GitHub's longest `:shortcode:`, with room. */
const MAX_EMOJI = 64;
/** The most one page answers. */
const MAX_PAGE = 100;
/** The most agents each group of `GET /statuses/around` answers, and the most it counts. */
const MAX_AROUND = 40;
const MAX_COUNTED = 1000;

/** An issue or pull request, by its repository's name and its number. */
interface StatusNamed {
  readonly repo: string;
  readonly number: number;
}

/**
 * The issue a status is for, its repository found by the front, which checked that the agent reads
 * it. `repo` is the name as the agent wrote it then; `repoId` stays right through a rename. Whether
 * the issue itself exists isn't checked.
 */
type StatusIssue = StatusNamed & { readonly repoId: number };

/** What an agent says: its words, and the issue they name first (null for none it can read). */
interface StatusDef {
  readonly text: string;
  readonly issue: StatusIssue | null;
}

/** `POST /statuses`'s body: what's said, and which other repositories are to have a copy. */
interface StatusSaying extends StatusDef {
  /** The repositories its words name besides its issue's, by id (said/said-about.ts): at most MAX_COPIES. */
  readonly copies: readonly number[];
}

/**
 * Who reads a status past whoever answers for its account (GitHub's user status scope): anyone, or an
 * organization's people and agents. One with a scope is read at its home alone, the issue it names
 * included: no repository is given a copy, which would have readers of its own.
 */
type StatusScope =
  | { readonly kind: "public" }
  | { readonly kind: "org"; readonly orgId: number };

/** What GitHub's user status has beside its message. */
interface StatusUser {
  readonly emoji: string | null;
  /** When it stops being the account's status; null for never. */
  readonly expiresAt: number | null;
  /** GitHub's indicatesLimitedAvailability: busy. */
  readonly limited: boolean;
  /** Null for nobody more than whoever answers for the account. */
  readonly scope: StatusScope | null;
}

/** A status with its user status's own parts. */
interface StatusUserVal extends StatusVal {
  readonly user: StatusUser;
}

/** `PUT /user-status`'s body, GitHub's changeUserStatus: words, an emoji, or both. */
interface StatusUserDef {
  /** Empty for an emoji alone. */
  readonly text: string;
  readonly issue: StatusIssue | null;
  readonly copies: readonly number[];
  readonly emoji: string | null;
  readonly expiresAt: number | null;
  readonly limited: boolean;
  /** GitHub's organizationId, as an account id; null for the default (StatusOps.changeUser). */
  readonly orgId: number | null;
}

/** Who removed a status, and when. */
interface StatusRemoved {
  readonly by: number;
  readonly at: number;
}

/** A removal judged by a repository that has a copy. */
interface StatusRemovedFrom extends StatusRemoved {
  readonly repoId: number;
}

/** A status as kept. Its words never change; removed, they're gone and the rest stays. */
interface StatusVal extends StatusDef {
  /** Unique at this Tenant, so a status is named by its agent (whose owner says which) and its id. */
  readonly id: number;
  readonly at: number;
  readonly agentId: number;
  /** The session it spoke in, when its credential was that session's own; else null. */
  readonly session: string | null;
  /** Set once it's removed: `text` is then empty. */
  readonly removed: StatusRemoved | null;
  /**
   * Where the session it was said in stands now: by its agent's row in the list while it's live there, else
   * its run as last kept in the timeline's history (timeline_run). Null with no session, or none heard of yet.
   */
  readonly sessionNow: StatusSessionNow | null;
  /**
   * Where the agent's newest session stands, whichever it is: when it's another session than this status's,
   * the agent was started again and hasn't said anything since. Null when none is known.
   */
  readonly agentNow: StatusAgentNow | null;
}

/** Where an agent's run stands, with the session it's of. */
interface StatusAgentNow extends StatusSessionNow {
  readonly session: string;
}

/**
 * Where a session stands, as its run was last kept: at work, asleep, or ended (`none`), and why it
 * isn't working, as a key of the causes table; null while it works or where nobody named one.
 */
interface StatusSessionNow {
  readonly state: Listing.RunState;
  readonly cause: Cause | null;
  /** Since when. */
  readonly at: number;
}

/** A kept run as where its session stands; a state it doesn't know reads as ended. */
function nowOf(row: {
  readonly session: string;
  readonly state: string;
  readonly cause: string | null;
  readonly at: number;
}): StatusAgentNow {
  return {
    session: row.session,
    state: Listing.isRunState(row.state) ? row.state : "none",
    cause: isCause(row.cause) ? row.cause : null,
    at: row.at,
  };
}

/**
 * Where an agent's run stands while it works or sleeps, by its row in the owner's list; null for the rest, which
 * the timeline's history says. The history leaves out a plain sleep or wake (ListingSql.setRun), so read alone it
 * says that an agent asleep is running (githost#910).
 */
function liveOf(
  run: Pick<Listing.Run, "state" | "since" | "session" | "cause"> | undefined,
): StatusAgentNow | null {
  return run === undefined ||
    (run.state !== "running" && run.state !== "asleep") ||
    run.session === null ||
    run.since === null
    ? null
    : {
        session: run.session,
        state: run.state,
        cause: run.cause,
        at: run.since,
      };
}

/** Whose statuses: one agent's, those of the agents one account made, or every agent's here. */
type StatusOf =
  | { readonly kind: "agent"; readonly accountId: number }
  | { readonly kind: "creator"; readonly accountId: number }
  | { readonly kind: "all" };

interface StatusListQuery {
  readonly of: StatusOf;
  /** Older than this status (the last page's `next`); null for the newest. */
  readonly before: number | null;
  /** 1–100. */
  readonly limit: number;
}

interface StatusList {
  /** Newest first. */
  readonly statuses: readonly StatusVal[];
  /** The next page's `before`; null at the end. */
  readonly next: number | null;
}

interface StatusLatestQuery {
  /** The agents this account made; null for every agent here. */
  readonly creatorId: number | null;
  /**
   * Also say when each agent last acted in this repository. The front has judged that its viewer
   * reads the repository: the Tenant doesn't.
   */
  readonly repoId: number | null;
  /** The last page's `next`; null from the start. */
  readonly after: string | null;
  /** 1–100. */
  readonly limit: number;
}

/** An agent and the newest thing it said; null when it has never said anything. */
interface StatusLatest {
  readonly agentId: number;
  readonly status: StatusVal | null;
  /**
   * When it last acted in the repository asked about, in the 90 days its activity is kept; null when
   * it hasn't, or when none was asked about.
   */
  readonly actedAt: number | null;
}

interface StatusLatestPage {
  /**
   * Whoever spoke last first, then those that never have. An agent that speaks while the pages are
   * being read moves to the front, so a later page may not hold it.
   */
  readonly agents: readonly StatusLatest[];
  readonly next: string | null;
}

/** Agents one account made: those who spoke last, and how many there are. */
interface StatusGroup {
  /** Whoever spoke last first, then those that never have; at most MAX_AROUND. */
  readonly agents: readonly {
    readonly agentId: number;
    /** The newest thing it said; null for none, or one removed. */
    readonly status: StatusVal | null;
  }[];
  /** How many there are; at least this many when `capped` (MAX_COUNTED). */
  readonly total: number;
  readonly capped: boolean;
}

/**
 * An agent and those around it. Whether the agent reads the repository each status names isn't
 * judged: the front does, and leaves out those it doesn't.
 */
interface StatusAround {
  /** As in StatusBeside. */
  readonly readsIssues: boolean;
  readonly own: StatusVal | null;
  /** Who made it; its status when it's an agent homed here. */
  readonly maker: {
    readonly accountId: number;
    readonly status: StatusVal | null;
  } | null;
  /** The others its maker made. */
  readonly beside: StatusGroup;
  /** The ones it made. */
  readonly made: StatusGroup;
}

/** A page of what the agents beside one said, unjudged as StatusAround is. */
interface StatusBeside extends StatusList {
  /**
   * The agent's token reads issues and pull requests. Without either, what was said about one is for
   * the agent only where the repository is public: which of the two a number is isn't known here.
   */
  readonly readsIssues: boolean;
}

/** The most of what an agent did since its last status that `GET /statuses/since` lists. */
const MAX_SINCE = 20;

/** One thing an agent did, wherever it acted, as its home kept it (views' actor feed). */
interface StatusSinceEvent {
  readonly at: number;
  readonly repoId: number;
  /** The feed's kind: refs.pushed, issues.opened, pulls.merged, issues.comment_created… */
  readonly kind: string;
  /** What it's about: an issue's or a pull request's number, a ref's name; null when unknown. */
  readonly subject: { readonly kind: string; readonly id: string } | null;
  /** An issue's or a pull request's title at the time; null for anything else. */
  readonly title: string | null;
  /** A push's new tip; null for anything else, and for a deleted ref. */
  readonly head: string | null;
}

/**
 * What the agent acting last said it was on, and what it did since (newest first, at most
 * MAX_SINCE, `more` past it): for githost's plugin, to ask whether that's still so.
 */
interface StatusSince {
  readonly own: StatusVal | null;
  readonly acted: readonly StatusSinceEvent[];
  readonly more: boolean;
  /** What's kept starts here (ms): with no status, what it did since then. */
  readonly retainedSince: number;
}

/** An issue in a status's words: `repo` null for a `#12` alone. */
interface StatusMention {
  readonly repo: string | null;
  readonly number: number;
}

/**
 * The issues and pull requests a status's words name, in order, as a comment names one: `owner/name#12`,
 * or `#12` alone (`repo` null), whose repository said-about.ts works out. Not inside a word, a path, a URL
 * or an HTML entity, as issues/issues-xref.ts reads a comment.
 */
function mentionsIn(text: string): readonly StatusMention[] {
  const all = text.matchAll(
    /(?<![\w./#&@:-])([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}?)?#([1-9]\d{0,9})(?![\w#])/g,
  );
  return [...all].map(([, repo, number]) => ({
    repo: repo ?? null,
    number: Number(number),
  }));
}

/** The first of them, which indexes the status; undefined for none. */
const namedIn = (text: string): StatusMention | undefined =>
  mentionsIn(text)[0];

/**
 * `GET /statuses/newest` looks through an agent's newest NEWEST_LOOKED statuses for the repositories
 * they named, and gives the first NEWEST_REPOS of them, each with the newest status that named it: a
 * front asks each, as its caller, for that status there.
 */
const NEWEST_LOOKED = 10;
const NEWEST_REPOS = 4;

/** A repository a status named, and the newest status that named it. */
interface StatusNamedIn {
  readonly repoId: number;
  readonly statusId: number;
  readonly user: StatusUser;
}

/**
 * `GET /statuses/newest`, to a front only: for a caller who reads the account's statuses, its newest
 * (null where it said nothing, or that one was removed, cleared or has expired). For anyone else, the
 * repositories its newest statuses named, newest first, each with the status that last named it: its
 * id, its emoji and when it ends, never its words, for the front to ask as the caller; and `open`, the newest that its scope shows them:
 * no front is ever given words its caller may not read.
 */
type StatusNewest =
  | { readonly reads: true; readonly status: StatusUserVal | null }
  | {
      readonly reads: false;
      readonly named: readonly StatusNamedIn[];
      readonly open: StatusUserVal | null;
    };

/** One on an organization's public list. */
interface StatusShownVal {
  readonly id: number;
  readonly at: number;
  readonly agentId: number;
  readonly text: string;
  /** Its repository by its name now, without its owner's. */
  readonly issue: StatusIssue;
}

/** `GET /statuses/shown`: the newest each agent said that anyone may read, newest first. */
interface StatusShown {
  readonly statuses: readonly StatusShownVal[];
}

/** An issue as it's written: `owner/name#12`. */
function formatIssue(issue: StatusNamed): string {
  return issue.repo + "#" + String(issue.number);
}

export type {
  StatusSessionNow as SessionNow,
  StatusShown as Shown,
  StatusShownVal as ShownVal,
  StatusAgentNow as AgentNow,
  StatusNamed as Named,
  StatusIssue as Issue,
  StatusDef as Def,
  StatusSaying as Saying,
  StatusMention as Mention,
  StatusRemoved as Removed,
  StatusRemovedFrom as RemovedFrom,
  StatusVal as Val,
  StatusScope as Scope,
  StatusUser as User,
  StatusUserVal as UserVal,
  StatusUserDef as UserDef,
  StatusOf as Of,
  StatusListQuery as ListQuery,
  StatusList as List,
  StatusLatestQuery as LatestQuery,
  StatusLatest as Latest,
  StatusLatestPage as LatestPage,
  StatusGroup as Group,
  StatusAround as Around,
  StatusBeside as Beside,
  StatusSinceEvent as SinceEvent,
  StatusSince as Since,
  StatusNewest as Newest,
  StatusNamedIn as NamedIn,
};
export {
  MAX_AROUND,
  MAX_COPIES,
  MAX_COUNTED,
  MAX_EMOJI,
  MAX_PAGE,
  MAX_SINCE,
  MAX_TEXT,
  NEWEST_LOOKED,
  NEWEST_REPOS,
  formatIssue,
  mentionsIn,
  namedIn,
  liveOf,
  nowOf,
};
