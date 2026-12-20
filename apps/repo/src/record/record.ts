// The record aspect's types: what a repository says about itself in Markdown (its status and plan, and
// the project folders that have theirs), read from git by the engine's record pass and kept in this
// Domain's SQL. The files are the truth; what's kept is derived and read from git again when it's
// lost. Principals are account ids: a commit's author is the account its email names on this host, or
// null (its name is still shown).
import type { ModelChoice } from "@githost/lib/agent-model";
import type * as Repo from "../repo/repo.ts";
import type { JobKit } from "../runner-queue/runner-queue.ts";

/** A file's front matter as githost reads it: top-level strings and lists. */
type Front = Readonly<Record<string, string | readonly string[]>>;

/** A commit's author: the account its email names here (null when none), and its git name. */
interface RecordWho {
  readonly accountId: Repo.AccountId | null;
  readonly name: string;
}

/** A commit: sha, subject, time (ms; git's are whole seconds) and author. */
interface RecordCommit {
  readonly sha: string;
  readonly subject: string;
  readonly at: number;
  readonly author: RecordWho;
  readonly merge?: true;
}

/** An activity row: a commit, its branch, and the deepest project holding its work. */
interface Activity extends RecordCommit {
  readonly branch: string;
  readonly project: string;
}

/** A status document: its markdown (at most 16 KiB), rendered, and its last change. */
interface Doc {
  readonly path: string;
  readonly branch: string;
  readonly markdown: string | null;
  readonly html: string | null;
  readonly truncated: boolean;
  readonly tooLarge: number | null;
  readonly last: RecordCommit | null;
}

/** A project's branch (`project/{name}`) against the default branch. */
interface ProjectBranch {
  readonly name: string;
  readonly sha: string;
  readonly ahead: number;
  readonly behind: number;
  /** Either count stopped at the engine's walk cap. */
  readonly capped: boolean;
  readonly aheadCapped: boolean;
  readonly behindCapped: boolean;
  readonly last: RecordCommit;
  readonly statusLine: string | null;
}

/** A project: a directory holding a status or plan file; the root is "", its parent null. */
interface Project {
  readonly path: string;
  readonly name: string;
  /**
   * The name it was started with ("Coast path" for `coast-path`): its status file's heading, when
   * that's what the folder is named for; otherwise null, and it goes by `name`.
   */
  readonly title: string | null;
  readonly parent: string | null;
  readonly statusPath: string | null;
  readonly statusLine: string | null;
  /** The project's branch, when its status (and so statusLine) is read there: it wrote it last. */
  readonly statusBranch: string | null;
  readonly plan: { readonly path: string; readonly heading: string } | null;
  readonly last: RecordCommit | null;
  readonly authors: readonly RecordWho[];
  readonly branch: ProjectBranch | null;
}

/** A branch of the repository against the default branch (the root page only). */
interface Branch {
  readonly name: string;
  readonly sha: string;
  readonly ahead: number;
  readonly behind: number;
  /** Either count stopped at the engine's walk cap. */
  readonly capped: boolean;
  readonly aheadCapped: boolean;
  readonly behindCapped: boolean;
  readonly last: RecordCommit;
}

/**
 * `.githost/config` as the pass read it: the status and plan file names, the projects' include and
 * exclude patterns, and the project branch pattern (null: off).
 */
interface Config {
  readonly status: readonly string[];
  readonly plan: readonly string[];
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  readonly branch: string | null;
}

/** What one pass stores whole (record_summary.body). */
interface Stored {
  readonly config: Config;
  /** Days its sessions' transcripts are kept: 0 for none, null for githost's default. */
  readonly transcriptDays: number | null;
  /** The folder its roles are in; null for the convention's. */
  readonly roles: string | null;
  readonly ref: string | null;
  readonly builtFrom: string | null;
  readonly configError: string | null;
  readonly configWarnings: readonly string[];
  readonly status: Doc | null;
  readonly plan: { readonly path: string; readonly heading: string } | null;
  readonly projectsTruncated: boolean;
  readonly notes: readonly {
    readonly path: string;
    readonly project: string | null;
    readonly heading: string;
    readonly last: RecordCommit;
  }[];
  readonly branches: readonly Branch[];
  readonly branchesTotal: number;
  readonly activity: readonly Activity[];
}

/** GET /record/guide?role=: a role's guide, read at `commit` from `files`, in order. */
interface Guide {
  readonly role: string;
  readonly commit: string;
  readonly files: readonly string[];
  /** It was longer than the limit, and cut. */
  readonly cut: boolean;
  readonly text: string;
  /** What the program gives its agents beyond githost's own, read at the same commit; null for nothing. */
  readonly kit: JobKit | null;
  /** The `model` and `effort` the role's file names in its front matter; null where it names none. */
  readonly runsOn?: ModelChoice | undefined;
}

/** A role a start could name, and what its file gives whoever is started in it. */
interface RoleHere extends ModelChoice {
  readonly role: string;
  readonly path: string;
  /** Why a start in it would be refused; null when its file reads. */
  readonly wrong: string | null;
}

/** GET /record/roles: the roles folder's files at `commit`; null before the first commit. */
interface Roles {
  readonly folder: string;
  readonly commit: string | null;
  readonly roles: readonly RoleHere[];
  /** There are more files than it lists. */
  readonly more: boolean;
}

/** GET /record/transcripts: days kept, 0 for none, null for githost's default. */
interface Transcripts {
  readonly days: number | null;
  /** Why the config didn't parse (`line N: …`), so `days` says nothing; null when it did. */
  readonly error: string | null;
}

/**
 * GET /record (?project=): the root's page, or one project's. `pending` until the first pass is
 * stored. A project page carries its own status document and activity, and its sub-projects.
 */
interface Summary extends Omit<Stored, "transcriptDays" | "roles"> {
  readonly pending: boolean;
  readonly computedAt: number | null;
  readonly project: ProjectPage | null;
  readonly projects: readonly ProjectPage[];
  readonly projectsTotal: number;
  /** The agents who have worked in the repository, as ProjectList has them. */
  readonly workers: readonly number[];
  /** The root's branches past the ones listed (branchesTotal is all of them). */
  readonly branchesTruncated: boolean;
  /** A project page: its activity and its sub-projects', on any branch, newest first. */
  readonly projectActivity: readonly Activity[];
  /** A project page: more commits than PAGE_ACTIVITY (the rest are in its git log). */
  readonly activityMore: boolean;
}

/** A project on a page: with how many projects are below it, at any depth. */
interface ProjectPage extends Project {
  readonly below: number;
}

/**
 * GET /record/projects (?under=&after=): the projects at and below `under` (the root: every one,
 * itself first), in path order after `after`, at most PROJECTS_PAGE; `next` the cursor past them.
 */
interface ProjectList {
  readonly projects: readonly ProjectPage[];
  readonly next: string | null;
  /** The pass stopped at its cap of projects (record.rs MAX_PROJECTS): some folders aren't listed. */
  readonly truncated: boolean;
  /** The agents who have worked in the repository, the latest first (at most WORKERS), by account. */
  readonly workers: readonly number[];
  /** No pass has been stored yet. */
  readonly pending: boolean;
}

/** POST /record/projects: a project to make, `name` under `parent` ("" the root). */
interface NewProject {
  readonly name: string;
  readonly parent: string;
}

/**
 * A project made: its status file's path and the commit that added it. Where the default branch
 * takes only pull requests, the commit is on a branch of its own (`project/<slug>`) and `pull` is
 * the pull request that proposes it; otherwise both are null.
 */
interface ProjectMade {
  readonly path: string;
  readonly commit: string;
  readonly branch: string | null;
  readonly pull: number | null;
}

/** Projects a page lists, at most. */
const PAGE_PROJECTS = 100;
/** A project page's activity, at most (the gateway's PAGE_ACTIVITY). */
const PAGE_ACTIVITY = 30;
/** Projects one GET /record/projects lists (the gateway's PROJECTS_PAGE). */
const PROJECTS_PAGE = 100;
/** Agents who have worked here that one answer names, the latest first. */
const WORKERS = 200;
/** A ref update's compute waits this long, so a burst of pushes is one pass. */
const COMPUTE_DELAY_MS = 1_500;

export type {
  Front,
  RecordWho as Who,
  RecordCommit as Commit,
  Activity,
  Doc,
  Project,
  ProjectBranch,
  Branch,
  Config,
  Stored,
  Transcripts,
  Guide,
  RoleHere,
  Roles,
  Summary,
  ProjectPage,
  ProjectList,
  NewProject,
  ProjectMade,
};
export {
  PAGE_PROJECTS,
  PAGE_ACTIVITY,
  PROJECTS_PAGE,
  WORKERS,
  COMPUTE_DELAY_MS,
};
