// The merged reads: a
// reader's repositories, reviews, events and search, as their home Tenant answers them merged with
// the org Tenants membership reaches. They run in repo's service scope, not in a Domain: the root
// reads the home and, with two or more sources, one `sources` child on the same Worker, which reads
// ≤ 4 sources or splits into ≤ 4 grandchildren. The cursor is compound (one position per source)
// and opaque to the reader; one outside the window answers 410 `cursor-gone`.

import type * as DirectoryRead from "@githost/directory/read";
import type { DomainStub } from "@githost/lib/domain-fetch";
import type * as Directory from "../tenant/directory/directory.ts";
import type * as Feed from "../tenant/feed/feed.ts";
import type * as Reach from "../tenant/reach/reach.ts";
import type * as Said from "../said/said.ts";
import type * as WikiText from "../tenant/wiki-text/wiki-text.ts";
import type * as Wiki from "../wiki/wiki.ts";
import type * as Reviews from "../tenant/reviews/reviews.ts";

/** What a front needs to call the merged reads: repo's service binding, and its service claims `on` the reader's seal. */
interface ReadsAccess {
  /** The `RepoService` binding, as far as the client uses it. */
  readonly RepoService: DomainStub;
  readonly token: string | undefined;
}

/** Most sources one `sources` child reads itself; past it, it splits into this many grandchildren. */
const MAX_CHILD_SOURCES = 4;

/** Longest an events read waits for something new (s), probing now and then every PROBE_EVERY_S. */
const MAX_WAIT_S = 25;
const PROBE_EVERY_S = 8;

interface ReposQuery extends Directory.ReposNarrow {
  /**
   * By name (absent: the default), creation, last update (a reader's recent repositories) or last
   * push (one never pushed counts as never), in `direction`.
   */
  readonly sort?: Directory.RepoSort;
  /** Absent: the sort's own, ascending by name and newest first by a time. */
  readonly direction?: Directory.Direction;
  readonly cursor: string | null;
  /** 1–100. */
  readonly limit: number;
  /** Repositories to pass over first, at most MAX_MERGED_SKIP; 0 when absent. */
  readonly skip?: number | undefined;
}

interface ReposAnswer {
  readonly repos: readonly Directory.OwnedEntry[];
  readonly cursor: string | null;
  /**
   * Sources the read left out: past its 16 (the reader's home first), their items aren't here.
   * Absent when every source was read.
   */
  readonly omitted?: number;
}

interface ReviewsQuery {
  readonly filter: Reviews.Query["filter"];
  readonly state: Reviews.Query["state"];
  /** Issues or pull requests only; null: both. */
  readonly kind: Reviews.Query["kind"];
  /** Words every title must hold (issue and pull request search); null: no search. */
  readonly q?: string | null;
  /** One repository's; null: every source's. */
  readonly repoId: number | null;
  /** Newest update first (absent: the default), or open pull requests the longest waiting first. */
  readonly sort?: "updated" | "waiting";
  /** A search's qualifiers; absent: none. */
  readonly narrow?: Reviews.Narrow | undefined;
  readonly cursor: string | null;
  readonly limit: number;
}

interface ReviewsAnswer {
  readonly reviews: readonly Reviews.Listed[];
  readonly cursor: string | null;
  /**
   * The matches across the sources read, when the narrowing asked to count and this was a first
   * page; `capped` when a source stopped counting at MAX_COUNT or didn't answer, so it's at least.
   */
  readonly total?: Reviews.Total | undefined;
  /**
   * The permissions the reader's token or grant lacks, by GitHub's names: issues or pull requests
   * aren't here without them, but for a public repository's. Absent when it lacks none.
   */
  readonly withheld?: readonly string[];
  /**
   * Sources the read left out: past its 16 (the reader's home first), their items aren't here.
   * Absent when every source was read.
   */
  readonly omitted?: number;
  /**
   * A source's list of one person's open pull requests, newest first, stopped at its MAX_COUNT:
   * the order covers what was read. Absent otherwise.
   */
  readonly incomplete?: true;
  /**
   * The reader reads more of a source's repositories than its list takes entries from: this many, those
   * pushed to most recently (Reviews.ReviewsAnswer's). Absent where every one is in it.
   */
  readonly heldTo?: number;
}

/**
 * Newest first a page at a time (`cursor`), or the tail (`after`, from an answer's `tail`): what
 * arrived since, oldest first, waiting up to `wait` seconds for something when nothing has.
 */
interface EventsQuery {
  readonly cursor: string | null;
  readonly limit: number;
  /** The tail's position; when set, `cursor` is unused. */
  readonly after: string | null;
  /** The tail only: seconds to wait when nothing's new (0 to MAX_WAIT_S). */
  readonly wait: number;
  /** One repository's events, one actor's, or both; null: all. Keep them across a cursor's pages. */
  readonly repoId: number | null;
  readonly actorId: number | null;
  /** A page's only: the kinds wanted, so it's filled with them and not cut down to them; absent, every kind. */
  readonly kinds?: readonly string[] | undefined;
  /** A first page's only: the newest events before this moment (ms); absent, the newest of all. */
  readonly until?: number | undefined;
}

/**
 * An event in the merge, with the Tenant whose feed it's from (the merge orders by at, tenant, seq).
 * In an answer, `seq` is the event's id: the same for every reader, and no order (reads-position.ts).
 */
interface MergedEvent extends Feed.Item {
  readonly tenantId: number;
}

interface EventsAnswer {
  readonly events: readonly MergedEvent[];
  /** The next page, older; null once every source is done, and always for the tail. */
  readonly cursor: string | null;
  /**
   * Where the tail resumes (`after=`): from a first page, every source's newest; from the tail,
   * past what it answered. Null when a source didn't answer, so the reader asks again.
   */
  readonly tail: string | null;
  /**
   * Sources the read left out: past its 16 (the reader's home first), their items aren't here.
   * Absent when every source was read.
   */
  readonly omitted?: number;
  /**
   * The tail only: Tenants this read started following, at their newest event, because `after` had
   * no position in them (the reader gained one since, or the repository moved to it). What they
   * held before isn't here; a first page has it. Absent when there were none.
   */
  readonly joined?: readonly number[];
  /**
   * The permissions the reader's token or grant lacks, by GitHub's names: events that ask for them
   * aren't here, but for a public repository's. Absent when it lacks none.
   */
  readonly withheld?: readonly string[];
  /** One actor's, who acted in more of a source's repositories than are read (Feed.EventsAnswer's). */
  readonly incomplete?: true;
}

interface SearchQuery {
  /** The words, without qualifiers (empty for none). */
  readonly q: string;
  /** The qualifiers, and whether to count. */
  readonly narrow?: Directory.SearchNarrow | undefined;
  readonly cursor: string | null;
  readonly limit: number;
  /**
   * "bm25": every public repository and the reader's own, by relevance over the public corpus,
   * paged by offset. Absent: the tier order, by cursor.
   */
  readonly rank?: "bm25" | undefined;
  /** With rank=bm25: "updated", the most recently pushed first, in place of relevance. */
  readonly sort?: "updated" | undefined;
}

/**
 * Matches in the search's order: with rank=bm25, relevance over every public repository and the
 * reader's own; else the tiers (directory-narrow.ts), by how the name meets the words, then pushed
 * newest first.
 */
interface SearchAnswer {
  readonly repos: readonly Directory.RepoEntry[];
  readonly cursor: string | null;
  /**
   * A first page asked to count: the sources' counts summed, `capped` when one stopped at its
   * MAX_SEARCH_COUNT or didn't answer.
   */
  readonly total?: Directory.SearchTotal | undefined;
  /**
   * Sources the read left out: past its 16 (the reader's home first), their items aren't here.
   * Absent when every source was read.
   */
  readonly omitted?: number;
}

/** Pages a search across wikis reaches: each request ranks these and checks who may read them. */
const MAX_WIKI_PAGES = 100;

/** `GET /reads/wikis`: the pages that say `q`, in every wiki the reader reads. */
interface WikisQuery extends WikiText.Narrow {
  /** Words as typed, "a phrase", NOT, OR, a word's start with *. */
  readonly q: string;
  /** From 1; page × perPage is at most MAX_WIKI_PAGES. */
  readonly page: number;
  readonly perPage: number;
}

/** A line of a page that matches, or the part of it around the match. */
type WikiLine = Omit<Wiki.FoundLine, "line">;

interface WikiPage {
  readonly repoId: number;
  readonly ownerId: number;
  readonly ownerLogin: string;
  /** The repository whose wiki it's in. */
  readonly repoName: string;
  readonly visibility: Directory.Visibility;
  readonly name: string;
  /** Its file in the wiki's repository. */
  readonly path: string;
  readonly title: string;
  readonly titleRanges: readonly Wiki.Range[];
  /** Lines of its best passage, at most 5; none when only the title matches. */
  readonly lines: readonly WikiLine[];
  /** When it last changed and who changed it; null where that isn't known for this page. */
  readonly updatedAt: number | null;
  readonly updatedBy: number | null;
}

/**
 * Best first. There's no count: `more` says only that a page the reader reads follows this answer's
 * last, so nothing here tells of one they can't.
 */
interface WikisAnswer {
  readonly pages: readonly WikiPage[];
  readonly more: boolean;
  /** `["contents"]` when the reader's token or grant lacks it: only public wikis were searched. */
  readonly withheld?: readonly string[];
  /** Owners past the 16 a read asks, whose wikis that aren't public weren't searched. */
  readonly omitted?: number;
  /**
   * A store or an owner's Tenant didn't answer, or a Tenant's search stopped before the last of the
   * pages the reader reads: more may match.
   */
  readonly incomplete?: true;
}

/** At most this many names and ids in one readable read (the directory's lookup). */
const MAX_READABLE = 100;

/**
 * `POST /reads/readable`: which of these `owner/name`s and repository ids the reader reads. At most
 * MAX_READABLE names and ids in all.
 */
interface ReadableBody {
  readonly names: readonly { readonly owner: string; readonly name: string }[];
  /** Repositories by id: a page naming others it holds only the ids of (cross-references). */
  readonly ids?: readonly number[] | undefined;
}

/**
 * The names the reader reads, each with the repository as its Tenant lists it (its id, its current
 * owner and name) and whether its default branch passes. A missing name and one the reader can't see
 * are both absent: alike.
 */
interface ReadableAnswer {
  /** When it was read, ms since the epoch. */
  readonly asOf: number;
  /**
   * An owner's repositories couldn't be read, so nothing is known of these, as asked: they may be
   * there or not. Empty when every owner answered.
   */
  readonly unread: {
    readonly names: readonly string[];
    readonly ids: readonly number[];
  };
  readonly found: readonly {
    /** The name as asked, `owner/name`; for an id, the repository's current `owner/name`. */
    readonly asked: string;
    readonly repo: Directory.NamedEntry;
  }[];
}

/** An issue or pull request: its repository as words name it, or by its id, and its number. */
type NamedRef = {
  readonly number: number;
  /** The page offers to close it: its repository is asked for the reader's exact role, and whose goal it is. */
  readonly closing?: true | undefined;
} & (
  | { readonly owner: string; readonly name: string }
  | { readonly repoId: number }
);

/** At most this many references in one named read, as many as one repository answers (Said.MAX_ISSUES). */
const MAX_NAMED = 100;
/** The repositories one named read asks: those named first. */
const MAX_NAMED_REPOS = 8;

/** What landed for an issue, with the agent whose words those are by login: absent where that can't be read. */
type NamedLanded = Omit<Said.Landed, "said"> & {
  readonly said?:
    | (NonNullable<Said.Landed["said"]> & {
        readonly login?: string | undefined;
      })
    | undefined;
};

/** `POST /reads/named`: what these references point to, for the reader. At most MAX_NAMED, the ones that matter most first. */
interface NamedBody {
  readonly refs: readonly NamedRef[];
  /** Ask what landed for each issue since then too (Said.Landed): of each repository's first Said.MAX_LANDED. */
  readonly landedSince?: number | undefined;
  /** Ask who merged each pull request merged since then, and what it still leaves the reader to do (Said.IssueNow's `mergedByYou` and `left`), and when the reader asked for changes on each open one (`changesByYou`): of each repository's first Said.MAX_LEFT. */
  readonly leftSince?: number | undefined;
}

/**
 * What each reference points to, by its place in `refs`. One the reader can't see and one that isn't
 * there are both absent from both lists: alike.
 */
interface NamedAnswer {
  readonly found: readonly {
    readonly ref: number;
    /** The repository's `owner/name` now, whatever name was asked. */
    readonly repo: string;
    readonly title: string;
    readonly isPull: boolean;
    readonly state: "open" | "closed" | "merged";
    /** When it was merged, or else closed; null while it's open. */
    readonly closedAt: number | null;
    /** Of an open issue the reader may close. */
    readonly mayClose?: true | undefined;
    /** With it: agents that answer to the reader and have the issue as their goal, by login (Said.IssueNow's `goalOf`). */
    readonly goalOf?: readonly string[] | undefined;
    readonly landed?: NamedLanded | undefined;
    readonly mergedByYou?: boolean | undefined;
    readonly changesByYou?: number | undefined;
    readonly mayMerge?: Said.IssueNow["mayMerge"];
    readonly mergeState?: Said.IssueNow["mergeState"];
    readonly mergeOf?: Said.IssueNow["mergeOf"];
    readonly left?: Said.IssueNow["left"];
  }[];
  /** In a repository the reader reads, and not looked up: past MAX_NAMED_REPOS, or it didn't answer. */
  readonly unread: readonly { readonly ref: number; readonly repo: string }[];
}

/** `POST /reads/readable/part` (the readable read's child): names by Tenant, ≤ MAX_READABLE in all. */
interface ReadablePartBody {
  readonly groups: readonly {
    readonly tenantId: number;
    /** Current names, as the Tenant lists them. */
    readonly names: readonly string[];
  }[];
}

interface ReadablePartAnswer {
  readonly repos: readonly Directory.NamedEntry[];
  /** Whether a Tenant couldn't be read, so its names are missing from `repos`. */
  readonly failed: boolean;
}

/** `GET /reads/assignable`: a repository's assignee picker, by login prefix. */
interface AssignableQuery {
  readonly owner: string;
  readonly name: string;
  /** A login prefix, any case; "" for everyone. */
  readonly q: string;
  /** A prefix of its own for who can be asked to review, listed too when it's given; "" for everyone. */
  readonly reviewersQ?: string | undefined;
  /** Accounts that come before the rest, in their order: at most 100. */
  readonly first?: readonly number[] | undefined;
  /** 1–100, of each list. */
  readonly limit: number;
}

interface AssignableAnswer {
  /** By login: people as their login, owned agents as `owner/name`. */
  readonly assignees: readonly DirectoryRead.Assignable[];
  /** Who can be asked to review, when asked for: they, and for triage and up whoever else has a role here. */
  readonly reviewers?: readonly DirectoryRead.Assignable[] | undefined;
  /** The org's teams that can be asked to review, with `reviewers`, for a reader inside the org. */
  readonly teams?: readonly Reach.AskableTeam[] | undefined;
  /** The repository's Tenant stopped at its bound (500 candidates): some may be missing. */
  readonly more: boolean;
}

/** One source as the root hands it to a child: the org's Tenant and the (sig, epoch) the home holds for the reader. */
interface SourceRef {
  readonly tenantId: number;
  readonly sig: string | null;
  readonly epoch: number;
  /** This source's position in the compound cursor. */
  readonly cursor: string | null;
}

/**
 * `POST /reads/sources`: the root's child (repo `sources`, through ctx.exports). `page` reads one
 * page from each source (head cache, page cache by (tenant, sig, kind, head), else the source's
 * `feed/pull`); `probe` reads each source's head and pulls only from those that moved.
 */
interface SourcesBody {
  readonly mode: "page" | "probe";
  readonly kind: Feed.PullKind;
  readonly limit: number;
  /** Repositories only: their order; absent, by name ascending. */
  readonly order?: Feed.RepoOrder | undefined;
  /** Reviews only (null otherwise): whose, and which state. */
  readonly filter: Reviews.Query["filter"] | null;
  readonly state: Reviews.Query["state"] | null;
  /** Search: the words a repository's name contains; reviews: the words every title holds; null otherwise. */
  readonly q: string | null;
  /** Reviews only (null otherwise, and then both): issues or pull requests. */
  readonly reviewKind: Reviews.Query["kind"];
  /** Events and reviews (null otherwise, and then all): one repository's. Events only: one actor's. */
  readonly repoId: number | null;
  readonly actorId: number | null;
  /** A page of events only: the kinds wanted; absent, every kind. */
  readonly kinds?: readonly string[] | undefined;
  /**
   * Repositories, reviews, search and wikis (null otherwise): what narrows them, as query parameters
   * (reviews-narrow.ts, directory-narrow.ts for repositories and search, or wiki-text-query.ts for wikis).
   */
  readonly narrow: string | null;
  /** ≤ 16; past MAX_CHILD_SOURCES the child splits. */
  readonly sources: readonly SourceRef[];
}

/** Each source's page, and its (sig, epoch) where it was ranked live, for the root to write home. */
interface SourcesAnswer {
  readonly pages: readonly {
    readonly tenantId: number;
    readonly page: Feed.PullAnswer | null;
    readonly ranked: { readonly sig: string; readonly epoch: number } | null;
  }[];
}

export type {
  ReadsAccess as Access,
  ReposQuery,
  ReposAnswer,
  ReviewsQuery,
  ReviewsAnswer,
  EventsQuery,
  MergedEvent,
  EventsAnswer,
  SearchQuery,
  SearchAnswer,
  WikiLine,
  WikiPage,
  WikisAnswer,
  WikisQuery,
  AssignableQuery,
  AssignableAnswer,
  NamedAnswer,
  NamedBody,
  NamedLanded,
  NamedRef,
  ReadableBody,
  ReadableAnswer,
  ReadablePartBody,
  ReadablePartAnswer,
  SourceRef,
  SourcesBody,
  SourcesAnswer,
};
export {
  MAX_CHILD_SOURCES,
  MAX_NAMED,
  MAX_NAMED_REPOS,
  MAX_READABLE,
  MAX_WIKI_PAGES,
  MAX_WAIT_S,
  PROBE_EVERY_S,
};
