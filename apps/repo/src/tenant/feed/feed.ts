// The feed aspect's contract: the Tenant's events, and the fed-views pull.
// A reader's Worker merges its home's answer with at most four sources'
// pulls; each source ranks the page for that reader with the one rule, and answers the reader's
// role signature and the Tenant's epoch, which key the merge's page cache.

import type * as Directory from "../directory/directory.ts";
import type * as Ingest from "../ingest/ingest.ts";
import type { StandingWaits, Stands } from "@githost/lib/standing";
import type * as Listing from "../listing/listing.ts";
import type * as Reach from "../reach/reach.ts";
import type * as Reviews from "../reviews/reviews.ts";
import type * as WikiText from "../wiki-text/wiki-text.ts";
import type * as Status from "../status/status.ts";

/** An event as a feed shows it. */
interface FeedItem {
  readonly seq: number;
  readonly at: number;
  readonly repoId: number;
  readonly actorId: number | null;
  readonly kind: string;
  readonly payload: Readonly<Record<string, unknown>>;
  /** What the event is about (an issue's or a pull request's number, a ref's name); null before it was kept. */
  readonly subject: Ingest.Subject;
  /** An issue's or a pull request's title at the event; null for any other subject. */
  readonly title: string | null;
}

/**
 * `repos`: repositories in `order`.
 * `wikis`: wiki pages of repositories that aren't public, best first.
 * `waiting`: open pull requests, the longest waiting first (reviews' filters apply).
 */
type PullKind = "repos" | "reviews" | "waiting" | "events" | "search" | "wikis";

/** A repository list's order, as the Tenant's directory pages it. */
interface RepoOrder {
  readonly sort: Directory.RepoSort;
  readonly direction: Directory.Direction;
}

interface PullQuery {
  /** Repositories only: which of them. */
  readonly repos?: Directory.ReposNarrow | undefined;
  readonly kind: PullKind;
  /** This source's position, opaque to the reader (the merge's compound cursor holds one per source). */
  readonly cursor: string | null;
  readonly limit: number;
  /** Repositories only: their order; absent, by name ascending. */
  readonly order?: RepoOrder | undefined;
  /** Reviews only (null otherwise, and then "all"): whose. */
  readonly filter: Reviews.Query["filter"] | null;
  /** Reviews only (null otherwise, and then "open"): which state. */
  readonly state: Reviews.Query["state"] | null;
  /**
   * Events only: the tail. Non-null reads the events after this seq, oldest first, instead of a
   * page newest first; `cursor` is then unused.
   */
  readonly after: number | null;
  /** Search: the words a repository's name contains; reviews: the words every title holds; null otherwise. */
  readonly q: string | null;
  /** Reviews only (null otherwise, and then both): issues or pull requests. */
  readonly reviewKind: Reviews.Entry["kind"] | null;
  /** Events and reviews (null otherwise, and then all): one repository's. */
  readonly repoId: number | null;
  /** Events only (null otherwise, and then all): one actor's. */
  readonly actorId: number | null;
  /** A page of events only: the kinds wanted; absent, every kind. */
  readonly kinds?: readonly string[] | undefined;
  /** Reviews only (null otherwise): a search's qualifiers. */
  readonly narrow: Reviews.Narrow | null;
  /** Search only: its qualifiers. */
  readonly search?: Directory.SearchNarrow | undefined;
  /** Wikis only: its qualifiers. */
  readonly wikis?: WikiText.Narrow | undefined;
}

/**
 * The signature of a reader whose page is theirs alone: the merge never files a page under it.
 * It's what an owner here, a reader with a direct grant, or a reader the
 * signature can't fully describe gets: each always asks the source.
 */
const NO_SIG = "none";

/** A source scans at most this many rows per page, so a reader who sees few gets a short page and a cursor. */
const MAX_PULL_SCAN = 2000;

interface PullAnswer {
  readonly repos?: readonly Directory.OwnedEntry[] | undefined;
  readonly reviews?: readonly Reviews.Listed[] | undefined;
  /** Reviews and search: the matches, when the narrowing asked to count and this was a first page. */
  readonly total?: Reviews.Total | undefined;
  readonly events?: readonly FeedItem[] | undefined;
  readonly wikis?: readonly WikiText.Found[] | undefined;
  readonly cursor: string | null;
  /**
   * Events only: the seq a tail resumes after. A page gives the feed's newest; a tail, the last row
   * it scanned (its `cursor` is non-null only when it stopped with more to read).
   */
  readonly head?: number | undefined;
  /** Events: EventsAnswer's. */
  readonly readTo?: number | undefined;
  /**
   * Events, reviews and wikis: the permissions the reader's token or grant lacks, whose items aren't here
   * (event-permissions.ts), by GitHub's names. Absent when it lacks none, or asked of one repository
   * a visitor reads whole.
   */
  readonly withheld?: readonly string[] | undefined;
  /** Reviews: one person's newest first stopped at MAX_COUNT of theirs (Reviews.ReviewsAnswer's). Wikis: stopped before the last of the reader's pages. Events: EventsAnswer's. */
  readonly incomplete?: true | undefined;
  /** Reviews: Reviews.ReviewsAnswer's. */
  readonly heldTo?: number | undefined;
  /** The reader's role signature in this Tenant, as the rule computed it now; NO_SIG: never cache. */
  readonly sig: string;
  readonly epoch: number;
}

/** The feed's head: what the merge's 2 s head cache holds. */
interface Head {
  readonly seq: number;
  readonly at: number;
  readonly epoch: number;
}

/** `GET /feed/events`: the Tenant's own feed for its owner, paged; 410 `cursor-gone` outside the window. */
interface EventsQuery {
  /** The seq the page starts below, or a moment (`untilCursor`): the newest before it. */
  readonly cursor: string | null;
  readonly limit: number;
  /** One actor's events (an agent's page); null: all. */
  readonly actorId: number | null;
  /** One repository's events; null: all. */
  readonly repoId: number | null;
  /** The kinds wanted, so a page is filled with them and not cut down to them; absent, every kind. */
  readonly kinds?: readonly string[] | undefined;
}

interface EventsAnswer {
  readonly events: readonly FeedItem[];
  /** Resumes below the last row scanned; null once the feed is done. */
  readonly cursor: string | null;
  /** With a cursor: the time of the last row scanned, shown or not, so a merge knows how far back this reaches. */
  readonly readTo?: number | undefined;
  /** One actor's, who acted in more repositories here than are read (MAX_ACTED): the rest aren't in it. */
  readonly incomplete?: true;
}

/** The events after a position, oldest first; `head` as PullAnswer has it. */
interface TailAnswer extends EventsAnswer {
  readonly head: number;
}

interface AgentStats {
  readonly agentId: number;
  /**
   * When it last did something, as far as is known: its latest event at any Tenant in the last 90 days, and for a
   * reader of its statuses also its newest status, a turn's beginning or end, and Claude last used.
   */
  readonly lastAt: number | null;
  /** Its latest push, at any Tenant, in the last 90 days. */
  readonly lastPushAt: number | null;
  /**
   * The repositories it was added to, here and at other Tenants, counted to at most REPOS_COUNTED, which reads as
   * "at least". A role on every repository here isn't among them: `roles` has that.
   */
  readonly repos: number;
  /** The most it may do; only for whoever manages it, the Tenant's owner. */
  readonly roles?:
    | {
        /** Its role on every repository here, those made later too; null for none. */
        readonly every: Reach.Role | null;
        /** The highest role it has on one it was added to; null where it was added to none, or githost can't say. */
        readonly highest: Reach.Role | null;
      }
    | undefined;
  /**
   * Its run as its Account last told it: its state, and the cause where it isn't working. Null when none is known, and for a reader who
   * doesn't read its statuses.
   */
  readonly now: Status.AgentNow | null;
}

/**
 * The most agents one read of /feed/agents counts: a page of the web's and MCP's (50). A longer page,
 * as REST's of 100, asks in pieces of this many.
 */
const MAX_AGENTS = 50;

/** How much of an agent's words a row of a list shows, in characters: the whole of them is `agent`'s. */
const SAID_SHOWN = 300;

/** The most of an agent's repositories /feed/agents counts: an agent with more reads as this many. */
const REPOS_COUNTED = 30;

/** How an agent stands, to one reader. Whose word it waits for isn't said, only whether that's the reader; of a `waiting` one, whose review or answer. */
interface StandsSaid extends Omit<Stands, "who" | "waits"> {
  readonly forYou: boolean;
  /** The reader made it: what stops it is theirs to put right, where an agent's maker can. */
  readonly madeByYou: boolean;
  /** What a `waiting` one waits for: what it started that still runs, and the kinds of thing it didn't start. Null for any other. */
  readonly waits: Pick<StandingWaits<number>, "started" | "on" | "who"> | null;
}

interface AgentsAnswer {
  readonly agents: readonly AgentStats[];
}

/**
 * Where each agent asked of stands now (GET /feed/agents/now): for those the caller reads statuses
 * of. `refused` names the rest, so a refusal is never read as "no session known" (null).
 */
interface AgentsNowAnswer {
  readonly agents: readonly {
    readonly agentId: number;
    readonly now: Status.AgentNow | null;
    /**
     * Whether it's starting, or asked awake, and waits for a place among its owner's agents running at
     * once (its listing's run and machine, as `waitsForPlace` reads them for the lists and REST).
     */
    readonly waitsForPlace: boolean;
    /**
     * Whom it can't go on without, as its listing keeps it; null when nobody, or a start held on somebody
     * else's machine, which is theirs alone to hear.
     */
    readonly asks: Listing.Asks | null;
    /**
     * How it stands, as the lists say it (standing.ts), for whoever waits for it or answers for it: null where it has no
     * listing row, and for a token that doesn't read what agents say (lib's words-about.ts), as `said` and `goal` are.
     */
    readonly stands: StandsSaid | null;
    /** What it last said it was on, to SAID_SHOWN; null when it has said nothing. */
    readonly said: {
      readonly text: string;
      readonly at: number;
      readonly cut: boolean;
    } | null;
    /** When it last did something (AgentStats' `lastAt`, for a reader of its statuses); null when nothing is known. */
    readonly lastActiveAt: number | null;
    /** The goal it was given: its sentence to SAID_SHOWN, where it stands, and whether it's the reader's to answer. */
    readonly goal: {
      readonly state: Listing.GoalState;
      readonly sentence: string;
      readonly mayAnswer: boolean;
    } | null;
  }[];
  readonly refused: readonly number[];
  /**
   * Where `needing` was asked for: those that need the reader wherever they are below, on this page or not, the first 20
   * of them, and whether there may be more. Absent for a service, and for a token that reads no words.
   */
  readonly needing?:
    | {
        readonly agents: AgentsNowAnswer["agents"];
        readonly more: boolean;
      }
    | undefined;
}

export type {
  AgentsAnswer,
  AgentsNowAnswer,
  FeedItem as Item,
  PullKind,
  PullQuery,
  RepoOrder,
  PullAnswer,
  TailAnswer,
  Head,
  EventsQuery,
  EventsAnswer,
  AgentStats,
  StandsSaid,
};
/**
 * The most events one merged page of the feed reads (pull's `events`, the reads' merge): deeper
 * than other pages' 100 so Home reads back to its reader's marker in one call after its first
 * (#393 J1: five pages of 100 one after another were most of a slow Home). Each source still scans
 * at most MAX_SCAN rows for it.
 */
const EVENTS_PAGE_DEEP = 400;

/** A cursor at a moment (ms), for a feed to find its own place from. */
const untilCursor = (ms: number): string => "@" + String(ms);
/** The moment a cursor names, or undefined for a seq's. */
function untilOf(cursor: string): number | undefined {
  const m = /^@(\d{1,15})$/.exec(cursor);
  return m === null ? undefined : Number(m[1]);
}

/** The most kinds one page of events is narrowed to. */
const MAX_KINDS = 20;
const KINDS_SAID = `kinds must be at most ${String(MAX_KINDS)} comma-separated feed kinds`;

/** Kinds as a query or a body gives them, comma-separated; undefined for what isn't. */
function kindsOf(raw: string): readonly string[] | undefined {
  const kinds = raw.split(",");
  return kinds.length <= MAX_KINDS &&
    kinds.every((k) => /^[A-Za-z0-9_.-]{1,64}$/.test(k))
    ? kinds
    : undefined;
}

export {
  EVENTS_PAGE_DEEP,
  KINDS_SAID,
  kindsOf,
  untilCursor,
  untilOf,
  MAX_AGENTS,
  SAID_SHOWN,
  MAX_PULL_SCAN,
  NO_SIG,
  REPOS_COUNTED,
};
