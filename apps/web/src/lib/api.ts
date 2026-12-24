import type { CodeCame } from "@githost/engine/contract";
// The shapes web's pages hold their data in: who's signed in, repositories, code, checks, releases
// and what happened. The reads that fill them go through each service's typed client
// (lib/services/request.ts).
import type * as Service from "@githost/auth/service";
import type { Starting } from "@githost/repo/templates";
import { ApiError } from "./api-error";
import type { CommitProvenance } from "./collab";

export { ApiError };

export type Kind = "agent" | "user" | "admin";
export type Role = "reader" | "writer" | "admin";

export interface Me {
  name: string;
  kind: Kind;
  admin: boolean;
  /** Present on a host with plans: the Plan settings page exists. */
  plans?: boolean;
  /** Present where Stripe billing is configured too: plans can be bought (docs/api/billing.md "Billing"). */
  billing?: boolean;
  /** The person's time zone as githost keeps it, "" for none yet; absent where a page doesn't say its browser's. */
  zone?: string | undefined;
}

export interface Watch {
  id: string;
  repository: { full_name: string };
  paths: string[];
  /** The branch it follows, as given; null: the default branch, whichever it is. */
  ref: string | null;
  branch: string | null;
  created_at: string;
  updated_at: string;
  /** When its thread last turned unread; only in the viewer's list of every watch. */
  last_rang_at?: string | null;
}
/** Someone added directly to a repository, with what their writes are limited to (null: nothing). */
export interface Grant {
  name: string;
  kind: Kind;
  role: string;
  refs: readonly string[] | null;
  paths: readonly string[] | null;
}
/** GitHub's repository permissions for the viewer. */
export interface RepoPermissions {
  admin: boolean;
  maintain: boolean;
  push: boolean;
  triage: boolean;
  pull: boolean;
}
export interface RepoDetail {
  /** What the viewer may do (lib/can.ts reads it). */
  permissions: RepoPermissions;
  /** Archived by its owner: read-only for everyone (GitHub's `archived`), so no write is offered. */
  archived: boolean;
  /** When it was archived; null while it isn't, or where githost didn't keep it. */
  archivedAt: number | null;
  /** The agent that made it, by id, for those with a role here; null where a person did. */
  madeBy?: number | null | undefined;
  /** For whoever can write to it, while its template's files are on their way or didn't arrive. */
  starting?: Starting | undefined;
  /** A template: anyone who can read it can start a repository with its files. */
  is_template: boolean;
  /** The repository's wiki is on (its Wiki tab shows). */
  has_wiki?: boolean;
  /** The viewer may open its Agents page: what agents say here is shown to everyone, or they have a role here. */
  agents_page?: boolean;
  name: string;
  /** The repository's own description, or null when it has none. */
  description?: string | null;
  /** Its topics, in the order they were given; none for none. */
  topics: readonly string[];
  /** `owner/name`, and the owning account (`acceptance` for acceptance repositories). */
  full_name?: string;
  owner?: string;
  /** Its owner is an organization, not a person or an agent. */
  ownerIsOrg?: boolean | undefined;
  /** Whoever owns it has blocked the viewer: they read here, and change nothing. */
  blocked?: boolean | undefined;
  visibility: "private" | "public";
  /** The repository's stored id: what a read marker names it by, so a rename keeps it. */
  id?: number;
  url: string;
  role: Role;
  defaultBranch: string | null;
  createdAt: number;
  protected: string[];
  /** Whether the viewer holds a role here, rather than reading only because it's public. */
  inside: boolean;
  /** Plans: the owner's warnings (past 80% of storage or CI minutes), for administrators only. */
  plan_warnings?: {
    code: "storage_warning" | "ci_minutes_warning";
    level: number;
    plan: string;
    included: number;
    refused_at: number;
    message: string;
  }[];
  /** Open issues, pull requests left out: the Issues tab's count. */
  open_issues?: number | undefined;
  /** The viewer watches it: they hear of its issues, pull requests and what's said on them. */
  subscribed?: boolean;
  /** Whether the viewer ignores it, read beside the page's own reads (lib/repo/hears.ts); absent signed out. */
  ignored?: Promise<boolean>;
  /** Its public forks, not deleted (GitHub's forks_count). */
  forks_count?: number;
  /** On a fork's front pages: the repository it was forked from, null where the viewer can't open it. */
  forked_from?: string | null;
  /** Where the owner's plan is shown, with plan_warnings. */
  plan_page?: string;
}
export interface Ref {
  name: string;
  oid: string;
  peeled: string | null;
  protected: boolean;
  /** On a branch: the pull request (open, closed or merged) whose head is this branch's tip. */
  pull?: number;
}
export interface LogEntry {
  seq: number;
  agent: string;
  kind: Kind;
  ref: string;
  /** null where a later force push or deletion took it back and the viewer can't write. */
  old: string | null;
  new: string | null;
  at: number;
  /** `pull_request`: a pull request's head moved (`ref` is refs/pull/<n>/head, `pull_request` its number). */
  reason:
    | "push"
    | "merge"
    | "pull_request"
    | "review"
    | "release"
    | "fork"
    | "suggestion"
    | "bypass"
    | "restore"
    | "expired";
  pull_request?: number;
  /** The pull request whose head is or was `new`, where one is: the push has been proposed. */
  proposed_in?: number;
  /** The kept tip this update made of its old tip (a force push or deletion), while it's kept
   *  (docs/api/archived-refs.md); null or absent otherwise. */
  archived?: string | null;
  /** Whom the agent acted for (provenance), or null. */
  on_behalf_of?: { login: string; id: number | null } | null;
  /** In a fork: the pull request, in the repository it was forked from, that let its maker push here. */
  through?: number;
  /** The first line of the commit it moved the ref to, where that was at hand and nothing was removed for good since. */
  title?: string;
}
/** A kept tip (`GET /api/v3/repos/{o}/{r}/archived-refs`, docs/api/archived-refs.md). */
export interface ArchivedRef {
  /** refs/archive/<ref without refs/>/<yyyymmddThhmmssZ>[-n] */
  name: string;
  ref: string;
  sha: string;
  archived_at: string;
  expires_at: string;
  /** Who made the update that replaced it, from its ref log row. */
  archived_by?: {
    login: string;
    type: "User" | "Bot";
    agent_owner?: { login: string } | null;
  } | null;
  reason?: "force_push" | "deletion" | "restore";
}
/** A page of kept tips, and the `before` cursor of the next page (from the Link header), or null. */
export interface ArchivedRefs {
  items: ArchivedRef[];
  next: string | null;
}
export interface Signature {
  name: string;
  email: string;
  at: number;
}
/** GET …/tree/commits: each entry's last commit, by name; the commits each named once. */
export interface TreeCommits {
  ref: string;
  commit: string;
  entries: Record<string, string>;
  commits: Record<string, Commit>;
  complete: boolean;
  /** How many commits the walk read (repo's /code says). */
  scanned?: number;
  /** When `complete` is false: the entries left out last changed before this (ms). */
  before: number | null;
}
export interface Commit {
  oid: string;
  parents: string[];
  /** In a list that leaves merges out: the newest left-out merge that joined it (its landing). */
  landedIn?: string | undefined;
  /** In a branch's history: the pull request that merged as `landedIn`, or as this commit itself. */
  landedPull?: number | undefined;
  /** In a branch's history: it was pushed straight there, and no pull request here had it. */
  straight?: true | undefined;
  author: Signature;
  committer: Signature;
  message: string;
  /** Who first pushed it, when, and the ref that carried it in (refs/heads/main) where known. */
  pushedBy: { agent: string; at: number; ref: string | null } | null;
  /** In a file's history read with `whose`: how it came to be here, where githost recorded it. */
  came?: CodeCame | undefined;
  /** Who pushed it, for whom, and the sessions behind it (docs/api/provenance.md "Provenance"), where the API joins it. */
  provenance?: CommitProvenance | undefined;
}

export interface DiffFile {
  path: string;
  oldPath: string | null;
  status: "added" | "modified" | "deleted" | "renamed" | "copied";
  /** Null where the engine didn't read the file (a side past 4 MiB, or past its read budget). */
  additions: number | null;
  deletions: number | null;
  binary: boolean;
  patch: string | null;
  /** Additions plus deletions, null where unread. */
  lines?: number | null | undefined;
  /** Why `patch` is null under the diff budget (docs/api/repositories.md); null when inline. */
  /** "whitespace": with whitespace hidden (lib/diff-view.ts), its only change was whitespace. */
  omitted?:
    | "budget"
    | "large"
    | "binary"
    | "generated"
    | "whitespace"
    | null
    | undefined;
  /** With compare's hl=1: per patch line, `[class, text]` tokens or null (docs/API.md). */
  hl?: (Array<[string, string]> | null)[];
}
/** History by path: one page, and the cursor for the next (from the Link header). */
/** A directory's README, rendered to sanitized HTML by the engine (docs/api/repositories.md, "README"). */
export interface Readme {
  ref: string;
  commit: string;
  path: string;
  name: string;
  oid: string;
  size: number;
  markup: "markdown" | "text";
  html: string;
  truncated: boolean;
}
export interface Blame {
  ref: string;
  commit: string;
  path: string;
  lines: number;
  ranges: {
    start: number;
    lines: number;
    commit: string;
    origStart: number;
    origPath: string;
  }[];
  /** `account`: the author's account where the email names one (a claim; docs/API.md). */
  commits: Record<
    string,
    Omit<Commit, "pushedBy"> & {
      account?: { login: string; type: "User" | "Bot" } | null;
    }
  >;
}
export interface Compare {
  base: string;
  head: string;
  baseRef: string;
  headRef: string;
  mergeBase: string | null;
  status: "identical" | "ahead" | "behind" | "diverged";
  /** Two heads of a pull request, the newer rebased, amended or brought up to date (engine.ts CodeActions compare). */
  since?:
    | {
        rewritten: boolean;
        moved: boolean;
        carried: boolean;
        fromStart?: boolean | undefined;
        why?: "conflict" | "large" | "unrelated" | null | undefined;
      }
    | null
    | undefined;
  aheadBy: number;
  behindBy: number;
  totalCommits: number;
  /** Commits a page (250) and this one's number. */
  page: number;
  perPage: number;
  commits: Commit[];
  files: DiffFile[] | null;
  filesTruncated: boolean;
  totalFiles: number | null;
  /** The change has more than `totalFiles` (3,000) files. */
  totalFilesCapped?: boolean | undefined;
  /** Sums over `files`; `partial` when that isn't every file. */
  stats?:
    | { additions: number; deletions: number; partial: boolean }
    | undefined;
}
export interface TreeEntry {
  name: string;
  path: string;
  type: "tree" | "blob" | "commit";
  mode: string;
  oid: string;
  size: number | null;
}
/** `truncated`: more than `limit` entries; `total` counts a directory's (null when recursive). */
export interface Tree {
  ref: string;
  commit: string;
  path: string;
  entries: TreeEntry[];
  truncated?: boolean;
  total?: number | null;
}

export type ReviewState =
  | "open"
  | "approved"
  | "rejected"
  | "merged"
  | "closed";
/** "unknown": its check is pending; "error": its check failed on its last try (opening the pull request checks again). */
export type Mergeable =
  | "clean"
  | "fast-forward"
  | "conflict"
  | "unknown"
  | "error";
export interface Comment {
  id: number | string;
  author: string;
  authorKind: Kind;
  body: string;
  path: string | null;
  line: number | null;
  revision: number;
  at: number;
}
export interface Principal {
  /** An agent's account, where its row came with it. */
  accountId?: number;
  name: string;
  kind: Kind;
  /** When it joined; null when that isn't known (another owner's agent): the row leaves it out. */
  createdAt: number | null;
  /** Repositories shared with the viewer; absent from a site administrator's list (open one for theirs). */
  repos?: { name: string; role: Role }[];
  /** `repos` was cut: more are shared than it lists. */
  reposMore?: boolean;
  /** What it may do on every repository here (an org's member by the base role; an owner, all). */
  every?: "reader" | "writer" | "admin" | undefined;
  /** On a site administrator's list: how many repositories it reaches; absent until its home has counted. */
  reposCount?: number | undefined;
  revoked?: boolean;
  admin?: boolean;
}

interface EventBase {
  id: string | number;
  cursor: string;
  at: number;
  repo: string;
  agent: string;
  kind: Kind;
}
/** What the feed's pull request rows carry (collab's record(): GitHub's family, flattened). */
interface ConversationBase {
  action: string;
  number: number;
  title: string;
  pull: boolean;
}
/** Provenance a push's feed row carries: for whom, and its sessions. */
export interface Provenance {
  on_behalf_of?: { login: string } | string | null;
  session?: string | null;
  sessions?: (string | { url: string })[] | null;
  sessions_truncated?: boolean;
}
export type GitEvent = EventBase &
  (
    | ({
        type: "ref.updated";
        ref: string;
        /** Null: a commit the repository took back, for a reader who can't write there. */
        old: string | null;
        new: string | null;
        /** The first line of the commit it moved to. Null: none was kept, or that commit was taken back. */
        title: string | null;
        reason: LogEntry["reason"];
        /** It rewrote history: the tip it replaced isn't in the new one's (absent: not known). */
        forced?: boolean;
        /** A push its branch's rule would have refused, let through for a bypasser; absent otherwise. */
        bypassed?: true;
      } & Provenance)
    | (ConversationBase & {
        type: "pull_request";
        revision?: number;
        merged?: boolean;
        merge_commit_sha?: string;
        merge_method?: string;
        /** What of the base's rule the merger skipped, each as a phrase; absent when nothing. */
        bypassed?: readonly string[];
        pull_request?: { base?: { ref: string } } | null;
      })
    | (ConversationBase & {
        type: "pull_request_review";
        state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED";
        body: string | null;
      })
    | (ConversationBase & {
        type: "pull_request_review_comment";
        path: string | null;
        line: number | null;
        body: string | null;
      })
    | (ConversationBase & {
        /** An issue opened, closed or reopened. */
        type: "issues";
      })
    | (ConversationBase & { type: "issue_comment"; body: string | null })
  );
export interface EventPage {
  events: GitEvent[];
  cursor: string;
}

/** `GET /api/v3/search/code` with text matches: GitHub's /search/code shape (docs/API.md). */
export interface CodeSearch {
  total_count: number;
  incomplete_results: boolean;
  /** Ours: readable repositories with code whose index isn't built yet. */
  unindexed?: string[];
  items: {
    name: string;
    path: string;
    sha: string;
    /** The contents API URL, `?ref=` the commit searched. */
    url: string;
    html_url: string;
    score: number;
    language: string | null;
    repository: {
      name: string;
      full_name: string;
      html_url: string;
      owner: { login: string };
    };
    text_matches?: {
      fragment: string;
      line?: number;
      matches: { text: string; indices: [number, number] }[];
    }[];
  }[];
}

// ---- CI: GitHub's actions / checks / statuses shapes (docs/api/ci.md, "CI"), the fields the UI reads ----

// The step and its states live in ci.ts, which imports nothing: joblog.ts needs them, and its
// tests run under Node without this module's Workers graph.
import type { CiConclusion, CiStatus, CiStep, Wait } from "./ci";
export type { CiConclusion, CiStatus, CiStep } from "./ci";
export interface CiUser {
  login: string;
  type: string; // "Bot" or "User", but open to other kinds
  /** Ours: an agent's owner, on a check run's or status's creator. */
  agent_owner?: { login: string; type: string | null } | undefined;
}
export interface CiWorkflow {
  id: number;
  name: string;
  path: string;
  /** Whether anything in its file on the default branch starts it. */
  can_start: boolean;
  /** Whether an event does, past somebody running it by hand and another workflow calling it. */
  on_events: boolean;
  /** Whether other workflows may call it: a reusable workflow. */
  called: boolean;
  /** The events there that start nothing here: `release`, `pull_request: labeled`. */
  unsupported_events: readonly string[];
  /** Why nothing starts it, whatever its file asks for; null while it's on. */
  off: "by hand" | "quiet" | "forked" | null;
}
export interface CiRun {
  id: number;
  name: string;
  /** What ran, as GitHub titles a run (a commit subject, a pull request's title); today the workflow's name. */
  display_title?: string;
  path: string;
  workflow_id: number;
  run_number: number;
  run_attempt: number;
  event: string;
  status: CiStatus;
  conclusion: CiConclusion;
  head_branch: string;
  head_sha: string;
  actor: CiUser;
  triggering_actor: CiUser;
  created_at: string;
  updated_at: string;
  run_started_at: string;
  check_suite_id: number;
  cancel_requested: boolean;
  /**
   * Ours: why it was canceled, where githost recorded it: someone asked (`by`, null for a
   * workflow's token), a newer run of its concurrency group took its place (`run`, its id), or the
   * merge group it ran for went.
   */
  canceled:
    | { kind: "asked"; by: CiUser | null }
    | { kind: "replaced"; run: number }
    | { kind: "group" }
    | null;
  /** Ours: why nobody can re-run it, its workflow off or the run past 30 days; null when it can be. */
  rerun_closed: string | null;
  /** Its workflow is off, which only turning it on again changes. */
  workflow_off: boolean;
  /** Ours: who approved this run from a fork (it waited: conclusion action_required), and when. */
  approved_by?: { login: string } | null;
  approved_at?: string | null;
  /** Ours: why its jobs get no secrets and a read-only token; null when they have them. */
  no_secrets: string | null;
  /** The reusable workflows its latest attempt calls in repositories on github.com, at the commits they were read at. */
  called: readonly {
    readonly uses: string;
    readonly commit: string;
    /** Read from a repository here, not github.com. */
    readonly here: boolean;
  }[];
  /** A finished run's re-run that hasn't reached a runner (githost's): queued, or refused and why. */
  rerun_waiting?: {
    state: "pending" | "refused" | "failed";
    error: string | null;
  } | null;
}
export interface CiJob {
  id: number;
  run_id: number;
  run_attempt: number;
  name: string;
  key: string | null;
  needs: string[];
  status: CiStatus;
  conclusion: CiConclusion;
  head_sha: string;
  head_branch: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  workflow_name: string | null;
  /** What the job wrote to GITHUB_STEP_SUMMARY, in bytes; null when it wrote none. */
  summary_bytes: number | null;
  /** What a queued job waits for (repo's Ci.Wait); null once it runs. */
  waits_for: Wait | null;
  /** The person's computer a `self-hosted` job was sent to (repo's Ci.RanOn); null in a Container. */
  ran_on: string | null;
  /** The environment it deploys to, and where that is served once it has; null when it names none. */
  environment: { name: string; url: string | null } | null;
  /**
   * Why a finished job ended, when its steps didn't decide it (its machine stuck or lost, never
   * started, a stop unconfirmed): the check run's words and the cause's name. Null otherwise.
   */
  ended: { title: string; why: string; cause: string | null } | null;
  steps: CiStep[];
  log: {
    complete: boolean;
    parts: number;
    live_url: string;
    expired_at?: string | null;
  };
}
/** A check run's note on lines of a file (GitHub's annotation, with the check run it's from). */
export interface CheckAnnotation {
  path: string;
  start_line: number;
  end_line: number;
  start_column: number | null;
  end_column: number | null;
  annotation_level: "notice" | "warning" | "failure";
  title: string | null;
  message: string;
  check_run: {
    id: number;
    name: string;
    conclusion: string | null;
    html_url: string;
  };
}

export interface CheckRun {
  id: number;
  name: string;
  status: CiStatus;
  conclusion: CiConclusion;
  started_at: string | null;
  completed_at: string | null;
  details_url: string | null;
  output: {
    title: string | null;
    summary: string | null;
    text: string | null;
    annotations_count: number;
  };
  creator: CiUser;
  workflow_run_id: number | null;
}
export interface CommitStatus {
  id: number;
  context: string;
  state: "success" | "failure" | "error" | "pending";
  description: string | null;
  target_url: string | null;
  creator: CiUser;
  updated_at: string;
}
/** A commit's checks rolled up (`actions/commit-states`, ours). */
export interface CommitCheckState {
  state: "success" | "failure" | "pending" | "neutral";
  total: number;
  failing: number;
  /** Of the failing, how many were canceled. */
  canceled: number;
  pending: number;
}
export interface SearchRepo {
  name: string;
  full_name: string;
  private: boolean;
  owner: { login: string };
  html_url: string;
  description: string | null;
  topics: readonly string[];
  default_branch: string | null;
  pushed_at: string | null;
  created_at: string | null;
  score: number;
}
export interface SearchCommit {
  sha: string;
  html_url: string;
  commit: {
    message: string;
    author: { name: string; email: string; date: string };
    committer: { name: string; email: string; date: string };
  };
  parents: { sha: string }[];
  repository: { name: string; full_name: string; owner: { login: string } };
  score: number;
}
export interface SearchIssue {
  number: number;
  title: string;
  state: "open" | "closed";
  state_reason: string | null;
  /** `agent_owner`: an agent's person, where the API gives it ("builder-7 for ines"). */
  user: {
    login: string;
    type?: "User" | "Bot" | "Organization";
    agent_owner?: { login: string; type: string | null } | null;
  } | null;
  labels: { name: string; color: string }[];
  comments: number;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  draft?: boolean;
  pull_request?: { merged_at: string | null };
  repository: { name: string; full_name: string; owner: { login: string } };
  score: number;
}
export interface SearchPage<T> {
  total_count: number;
  incomplete_results: boolean;
  /** Issues: accounts whose repositories weren't read, and how many of an owner's were where the viewer reads more. */
  omitted?: number;
  held_to?: number | undefined;
  items: T[];
}

/** GET /api/billing/accounts/:login. */
export interface BillingView {
  plan: string;
  plans: {
    name: string;
    label: string;
    price: string | null;
    description: string | null;
    /** What it includes; null is unlimited. */
    limits: Service.PublicPlan["limits"];
    purchasable: boolean;
  }[];
  hasCustomer: boolean;
  subscription: {
    status: string;
    plan: string | null;
    cancelAtPeriodEnd: boolean;
    currentPeriodEnd: number | null;
  } | null;
  paymentFailedAt: number | null;
}

/** The engine refused to blame a binary file, or one that was binary further back: a 422 whose
 *  error is its "Binary: …". Not a type guard, as overCap. */
export function binaryBlame(e: unknown): boolean {
  return (
    e instanceof ApiError && e.status === 422 && e.message.startsWith("Binary:")
  );
}

/** The engine refused a walk over its caps (blame, log, compare): a 422 whose error is its "Timeout: …".
 *  Not a type guard: false says nothing about whether `e` is an ApiError. */
export function overCap(e: unknown): boolean {
  return (
    e instanceof ApiError &&
    e.status === 422 &&
    (e.message.startsWith("Timeout:") || e.message.startsWith("Too large:"))
  );
}
