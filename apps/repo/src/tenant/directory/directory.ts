// The directory aspect's contract: the Tenant's copies of its repositories and accounts, built
// only from the owners' streams (ingest), and the listings and search over them. Principals are
// account ids; a login is display only, and lives here, updated by Account's rename.
import type * as DefaultChecks from "../../default-checks/default-checks.ts";
import type * as Reach from "../reach/reach.ts";

type Visibility = "public" | "private" | "internal";

/** Bots are agents: they live in their owner's Tenant. */
type AccountKind = "User" | "Organization" | "Bot";

/** A repository as a listing shows it. */
/** A push as a repository's row shows it: the ref, and the account that pushed (null: none recorded). */
interface LastPush {
  readonly accountId: number | null;
  readonly ref: string;
}

interface RepoEntry {
  readonly repoId: number;
  readonly name: string;
  readonly ownerId: number;
  readonly ownerLogin: string;
  readonly visibility: Visibility;
  /** When Repo created it: the repo/created event's time, ms since the epoch. */
  readonly createdAt: number;
  /** Repo's own facts (repo/facts); null until the first arrives. */
  readonly description: string | null;
  /** Its topics, in the order they were given; none until its facts give some. */
  readonly topics: readonly string[];
  readonly defaultBranch: string | null;
  /** The repository this is a fork of; null when it isn't one. */
  readonly parentId: number | null;
  /** When the repository last changed, ms since the epoch: its creation until facts say otherwise. */
  readonly updatedAt: number;
  /** The last push to any ref; null before the first. */
  readonly pushedAt: number | null;
  /** The latest push to a ref that isn't a review ref: the ref and who pushed it; null before the first. */
  readonly lastPush: LastPush | null;
  /** How many refs the repository has, leaving out review refs (refs/reviews/*). */
  readonly refs: number;
  /** How many of its pull requests are open. */
  readonly openPulls: number;
  /**
   * Whether it's archived, and whether its wiki and its issues are on, as its owner's Tenant says
   * (OwnedEntry). A search's public repositories come from the public facts, which don't, so they
   * leave these out.
   */
  readonly archived?: boolean | undefined;
  readonly hasWiki?: boolean | undefined;
  readonly hasIssues?: boolean | undefined;
  readonly isTemplate?: boolean | undefined;
  /**
   * The reader's role by the one rule: the lowest over the principal and each link of its chain,
   * before an agent's token narrows what it may do. Null for a service reading every repository,
   * and for a signed-out reader.
   */
  readonly role: Reach.Role | null;
}

/** A repository as its owner's Tenant reads it; a search's, from the public facts, says less. */
interface OwnedEntry extends RepoEntry {
  /** Whether it's archived: read-only to everyone, so nothing in it waits on anyone. */
  readonly archived: boolean;
  /** Whether its wiki is on. */
  readonly hasWiki: boolean;
  /** Whether its issues are on. */
  readonly hasIssues: boolean;
  /** Whether a repository can be started from it (templates/). */
  readonly isTemplate: boolean;
}

/**
 * Who a listing is for. `all`: Account acting for an account (its deletion and billing), which
 * reads every repository; `public`: a signed-out reader; `account`: a principal and its chain,
 * each link's reach bounding it.
 */
type Reader =
  | { readonly kind: "all" }
  | { readonly kind: "public" }
  | {
      readonly kind: "account";
      /** The principal first, then each link of its chain. */
      readonly accounts: readonly number[];
      /** A fine-grained token's repositories (null: it names none, or there's no token). */
      readonly tokenRepos: readonly number[] | null;
      /** A fine-grained token's permissions, by GitHub's names (null: there's no token). */
      readonly tokenScopes: Readonly<Record<string, "read" | "write">> | null;
    };

/** An account the Tenant knows: its own, its agents', its members', and its grantees'. */
interface AccountEntry {
  readonly accountId: number;
  readonly login: string;
  readonly kind: AccountKind;
  readonly name: string;
  readonly ownerId: number | null;
}

/**
 * How a repository list orders (GitHub's orders): `name`, which within one
 * owner is GitHub's full_name (case-insensitive), `created`, `updated` or `pushed` (repo/facts). Each pages by a keyset on (key,
 * repoId) over its own index, never an offset.
 */
type RepoSort = "name" | "created" | "updated" | "pushed";

type Direction = "asc" | "desc";

/**
 * What a reader is to an owner whose repositories they read, by GitHub's names for `affiliation`: its
 * own account (an agent of its is too), a member of it, or neither, reading by a role they were given.
 */
type Affiliation = "owner" | "organization_member" | "collaborator";

/** What a merged list of the reader's repositories keeps; undefined: all of it. */
interface ReposNarrow {
  readonly privacy?: "public" | "private" | undefined;
  /** Owners the reader is one of these to. */
  readonly affiliations?: readonly Affiliation[] | undefined;
}

/**
 * `GET /directory/repos`. GitHub's defaults: `name` ascending; the times descending. `cursor` is
 * the last answer's `next`, opaque, and only good for the same sort and direction (400 otherwise).
 */
interface ListReposQuery {
  /** Only this owner's repositories (an agent's live in its owner's Tenant); null: all of them. */
  readonly ownerId: number | null;
  readonly sort: RepoSort;
  /** Null: the sort's default. */
  readonly direction: Direction | null;
  readonly cursor: string | null;
  /** 1–100. */
  readonly limit: number;
  /** Repositories the reader sees to pass over first; 0 when absent. */
  readonly skip?: number | undefined;
  /** Only public, or only private and internal, repositories; undefined: either. */
  readonly privacy?: "public" | "private" | undefined;
  /** Only forks (true), or only those that aren't (false); undefined: either. */
  readonly fork?: boolean | undefined;
  /** Only templates; absent: any repository. */
  readonly template?: true | undefined;
}

interface ListReposAnswer {
  readonly repos: readonly OwnedEntry[];
  /** The cursor for the next page; null at the end. */
  readonly next: string | null;
  /**
   * One owner's list only (null for all of them): how many repositories it has, as the reader may
   * count them; with `privacy` or `fork`, still the owner's whole count, which bounds those listed.
   */
  readonly count: RepoCount | null;
}

/**
 * An owner's repository count, kept as repositories come and go (never a scan): `all` for a reader
 * who sees every one of them (the owner, an org owner, a member under a base role, and their agents
 * with no narrower token), `public` for anyone else.
 */
interface RepoCount {
  readonly n: number;
  readonly of: "all" | "public";
}

const MAX_LIST_REPOS = 100;

interface ByNameBody {
  /** At most 100 repository names, without the owner. */
  readonly names: readonly string[];
}

/** A repository read by name. */
interface NamedEntry extends OwnedEntry {
  /**
   * Whether its default branch passes its checks, as its Repo last said. Null: not known yet, which
   * isn't "no checks" (`state: "none"`). Absent: the reader's token or grant may not read its
   * checks, issues and pull requests.
   */
  readonly checks?: DefaultChecks.Val | null;
  /**
   * While it's failing and an open issue or pull request is about it: which of the owner's agents have that as their goal
   * and are at work on it, of those whose goals the reader may read. Absent where none is, or where the reader may not
   * know of one: the two answer alike, so nobody learns that there's an agent they can't see (githost#1132).
   */
  readonly working?: readonly NamedWorker[];
  /** Where none is at work on it: which of the owner's agents it's assigned to, told to the same readers and absent alike. */
  readonly assigned?: readonly NamedWorker[];
}

/** An agent at work: its id, and its login within its owner's, `scout` of `ada/scout`. */
interface NamedWorker {
  readonly accountId: number;
  readonly login: string;
}

interface ByNameAnswer {
  readonly repos: readonly NamedEntry[];
}

/** `GET /directory/repos/:repoId/agents`: those of the ids asked that have a role there. */
interface WithRoleAnswer {
  readonly agents: readonly number[];
}

/** `GET /directory/repos/shown`: of the ids asked, those public now. */
interface ShownAnswer {
  readonly public: readonly number[];
  /** Those of them that show everyone what agents say about them. */
  readonly shown: readonly number[];
}

interface SearchQuery {
  readonly q: string;
  readonly narrow?: SearchNarrow | undefined;
  readonly cursor: string | null;
  readonly limit: number;
}

/** An inclusive range of ms since the epoch; null leaves a side open. */
interface SearchRange {
  readonly min: number | null;
  readonly max: number | null;
}

/**
 * What a repository search narrows to beyond its words: main's in:, org: and user:, and pushed:
 * qualifiers, and whether to count the matches. Wire form: directory-narrow.ts.
 */
interface SearchNarrow {
  /** Where the words match: the name, the description, or (undefined) either. */
  readonly in?: "name" | "description" | undefined;
  /** org: or user:, the owner's login (any case). */
  readonly owner?: string | undefined;
  /** topic:, a topic the repository has (lowercase). */
  readonly topic?: string | undefined;
  readonly pushed?: SearchRange | undefined;
  /** Count the matches (a first page only), up to MAX_SEARCH_COUNT. */
  readonly count?: true | undefined;
}

/** A count of matches; `capped` when there were more than `count`. */
interface SearchTotal {
  readonly count: number;
  readonly capped: boolean;
}

/** The most matches a search counts in one Tenant. */
const MAX_SEARCH_COUNT = 1000;

interface SearchAnswer {
  readonly repos: readonly OwnedEntry[];
  readonly cursor: string | null;
  /** The matches, when the narrowing asked to count and this was a first page. */
  readonly total?: SearchTotal | undefined;
}

/** `POST /directory/accounts/which`: at most 100 account ids. */
interface AccountsBody {
  readonly ids: readonly number[];
}

/** The ids known here; an unknown id is left out. */
interface AccountsAnswer {
  readonly accounts: readonly AccountEntry[];
}

export type {
  AccountsBody,
  AccountsAnswer,
  Visibility,
  AccountKind,
  RepoEntry,
  OwnedEntry,
  LastPush,
  AccountEntry,
  ListReposQuery,
  ListReposAnswer,
  RepoCount,
  RepoSort,
  Affiliation,
  ReposNarrow,
  Direction,
  Reader,
  ByNameBody,
  ByNameAnswer,
  NamedEntry,
  NamedWorker,
  ShownAnswer,
  WithRoleAnswer,
  SearchQuery,
  SearchRange,
  SearchNarrow,
  SearchTotal,
  SearchAnswer,
};
export { MAX_LIST_REPOS, MAX_SEARCH_COUNT };
