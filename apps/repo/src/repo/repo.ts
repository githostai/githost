// The Repo Domain's composing aspect: the repository entity, and the shapes every aspect's routes
// share (principals, pages, errors). See ARCHITECTURE.md, "Who owns which data".
//
// Principals are account ids, never logins. A login is display only, kept in one place
// (directory.accounts), so a rename never rewrites a repository's rows. A front that shows
// names resolves the ids it was given with one bulk directory read.
//
// These are Repo's own shapes. GitHub's REST and webhook shapes are built from them by
// @githost/github-shapes, in the fronts and in the webhook delivery consumer, never here.

import type * as GithubImport from "../github-import/github-import.ts";
import type * as Audit from "@githost/lib/audit";
import type { HooksService } from "@githost/hooks/client";
import type * as Inbound from "@githost/lib/inbound";
import type * as ForksPort from "../forks/forks-port.ts";
import type * as TemplatesPort from "../templates/templates-port.ts";
import type * as Templates from "../templates/templates.ts";
import type * as BeaconPort from "./beacon-port.ts";
import type * as CrossRefsPort from "./cross-refs-port.ts";
import type * as ProjectFactsPort from "./project-facts-port.ts";
import type {
  DurableObjectNamespace,
  DurableObjectState,
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import type { Env } from "../cloudflare.ts";
import type { Claims, IssuerName } from "@githost/lib/claims";
import type * as Directory from "./directory-port.ts";
import type * as Wiki from "../wiki/wiki.ts";
import type * as Engine from "./engine-port.ts";
import type * as JobsPort from "./jobs-port.ts";
import type * as PlanPort from "./plan-port.ts";
import type * as Inbox from "./inbox-port.ts";
import type * as Tenant from "./tenant-port.ts";
import type * as Usage from "../tenant/usage/usage.ts";
import type { RunMessage } from "../pushhooks/pushhooks.ts";
import type * as WebhooksPort from "../webhooks/webhooks-port.ts";
import type { Reads } from "@githost/directory/d1";
import type { Covers } from "./patterns.ts";

/** An account's id (directory.accounts): a user, an organization or an agent. */
type AccountId = number;

/** Milliseconds since the epoch. */
type Millis = number;

/** A git object id, 40 hex characters. */
type Oid = string;

/** Who did something: the account, and for an agent, the account it acts for. */
interface RepoActor {
  readonly accountId: AccountId;
  /** An agent's owner (Bot kind), or null for a person or an organization. */
  readonly ownerId: AccountId | null;
  /**
   * The program a person did it through, their personal token's name then: "mona via agent-programs"
   * (githost#112, lib's viaOf). Absent for what they did themselves, and for an agent's.
   */
  readonly via?: string | undefined;
  /** The app id GitHub's performed_via_github_app gives that program (lib's viaAppOf); with `via`. */
  readonly viaApp?: number | undefined;
  /** Never on an account: what tells it from someone outside (RepoOutsider). */
  readonly outside?: undefined;
}

/**
 * Someone who wrote something elsewhere that was copied here, and who has no account here for it: shown
 * as "octocat on GitHub". Never matched to an account, not even one known to be theirs: anyone may copy
 * a public repository, and a match would tell them whose account is whose (githost#605).
 */
interface RepoOutsider {
  readonly outside: {
    readonly host: "github.com";
    /** Their id there, which a rename keeps: what two of them are compared by. */
    readonly id: number;
    /** Their login there when it was copied. */
    readonly login: string;
  };
}

/** Whoever something here is by. Only an account can act, be asked, be told or be compared by its id. */
type RepoAuthor = RepoActor | RepoOutsider;

/**
 * Every response that a front may answer 304 for carries its version: a value that changes
 * whenever anything the response holds changes. The front's ETag is derived from it.
 */
interface RepoVersioned {
  readonly version: string;
}

/** What a caller's credential kept out of an answer (can.ts withheldBy). */
interface RepoWithheld {
  /** The permissions it lacks, by GitHub's names. Absent when it lacks none. */
  readonly withheld?: readonly string[] | undefined;
}

/** One page of a list, oldest-first or as the route says, and the cursor of the next, if any. */
interface RepoPage<T> extends RepoWithheld {
  readonly items: readonly T[];
  readonly next: string | null;
}

/** A page request. `limit` is at most MAX_PAGE; a larger one is refused, not cut. */
interface RepoPageParams {
  readonly cursor?: string | undefined;
  readonly limit?: number | undefined;
  /** Items to pass over first, at most MAX_SKIP (a page asked by its number); 0 when absent. */
  readonly skip?: number | undefined;
}

const MAX_PAGE = 100;

type RepoVisibility = "public" | "private" | "internal";

/**
 * A repository's state. `deleted`: in its restore window (RESTORE_WINDOW_DAYS), not-found to every
 * route but restore and purge. `deleting`: purged, its saga releasing what it held, then the wipe.
 */
type RepoState = "live" | "deleted" | "deleting";

interface RepoRef {
  readonly repoId: number;
}

interface RepoDef extends RepoRef {
  readonly ownerId: AccountId;
  /** The payer: the owner, or for an agent's repository, the agent's owner. */
  readonly tenantId: AccountId;
  readonly name: string;
  readonly visibility: RepoVisibility;
}

interface RepoVal extends RepoDef, RepoVersioned {
  readonly description: string | null;
  readonly homepage: string | null;
  /** Its topics, lowercase, in the order they were given; at most MAX_TOPICS (repo-messages.ts). */
  readonly topics: readonly string[];
  readonly defaultBranch: string;
  readonly state: RepoState;
  /** Bumped by each transfer: a stale transfer (an older generation) is a no-op. */
  readonly generation: number;
  /**
   * Its streams' epoch: raised by each transfer, and by a point-in-time recovery (pitr-ops.ts), after
   * which whoever it tells takes what it says now in place of what they held.
   */
  readonly epoch: number;
  /** The repository this is a fork of, or null. */
  readonly parentId: number | null;
  readonly settings: RepoSettings;
  readonly createdAt: Millis;
  readonly updatedAt: Millis;
  /** The last push to any ref, or null. */
  readonly pushedAt: Millis | null;
  /**
   * When it was archived; null while it isn't (settings.archived), and in one archived before this
   * was kept. A wiki doesn't keep it: its repository's says.
   */
  readonly archivedAt: Millis | null;
  /**
   * In a wiki, its parent's id: who may read and write it is decided as for the parent (can.ts).
   * Null for any other repository.
   */
  readonly wikiOf: number | null;
  /** In a repository whose wiki has been made, the wiki's id; null otherwise. */
  readonly wikiId: number | null;
  /** The agent that made it; null for a person, and in one made before this was kept. */
  readonly madeBy: number | null;
  /**
   * The size of its git data, in bytes: every pack it lists that isn't hidden, a fork's borrowed ones with them. What
   * its owner pays for is stored_bytes (stored/stored.ts). A push changes it without a new version, as it does pushedAt.
   */
  readonly gitBytes: number;
}

interface RepoSettings {
  readonly hasIssues: boolean;
  readonly hasProjects: boolean;
  readonly hasWiki: boolean;
  readonly archived: boolean;
  readonly allowMergeCommit: boolean;
  readonly allowSquashMerge: boolean;
  readonly allowRebaseMerge: boolean;
  readonly allowAutoMerge: boolean;
  readonly deleteBranchOnMerge: boolean;
  /** GitHub's `allow_update_branch`: a pull request behind its base offers Update branch, whatever its rule asks. */
  readonly allowUpdateBranch: boolean;
  /**
   * Whether what agents say about the issues here is for everyone who can read the repository, not
   * only those with a role in it (said/said-ops.ts). Off until an administrator turns it on, and off
   * again whenever the visibility changes, so that never publishes words by itself.
   */
  readonly publicStatuses: boolean;
  /**
   * GitHub's `security_and_analysis.secret_scanning_push_protection`: whether a githost token found in a push
   * refuses it. Off, it's let through and still revoked (secret scanning is always on).
   */
  readonly secretScanningPushProtection: boolean;
  /** GitHub's `is_template`: whoever can read it can start a repository with its files (templates-ops.ts). */
  readonly isTemplate: boolean;
}

/** What the caller may do here, computed by can() for the caller of the route. */
type RepoPermission = "read" | "triage" | "write" | "maintain" | "admin";

/** GET / answers the repository and the caller's own permissions. */
interface RepoView {
  readonly repo: RepoVal;
  /** null for an anonymous caller. */
  readonly permission: RepoPermission | null;
  /** No ref yet: GitHub's default_branch is null until the first push. */
  readonly empty: boolean;
  /** The protected ref patterns, in the order they were protected (our `protected_refs`). */
  readonly protectedRefs: readonly string[];
  /** The rules in force, in that order: each pattern with those it leaves out. */
  readonly protects: readonly Covers[];
  /** Open pull requests (the header's count): one aggregate over the issues table. */
  readonly openPulls: number;
  /**
   * Open issues, pull requests left out (the Issues tab's count): one row, kept by triggers.
   * Always answered by GET /; optional for the views other callers build (tests' fakes).
   */
  readonly openIssues?: number;
  /**
   * Its public direct forks not deleted (GitHub's forks_count): one row, kept as forks come and go.
   * Always answered by GET /; optional for the views other callers build (tests' fakes): read as 0.
   */
  readonly forksCount?: number;
  /**
   * How many watch it (GitHub's subscribers_count): one row, kept by triggers. Always answered by
   * GET /; optional for the views other callers build (tests' fakes): read as 0.
   */
  readonly subscribersCount?: number;
  /**
   * The caller holds a role here (owner, grant, team, membership), not only the visibility's read:
   * who holds roles is shown to those inside.
   */
  readonly inside: boolean;
  /**
   * The copy of a GitHub repository's issues made here, once somebody has begun one (github-import): how far it is,
   * and what came. One row. Which pull requests are still open there is GET /github-import's to say.
   */
  readonly copied?: GithubImport.Standing;
  /** Set when the caller watches it (the subscriptions aspect): they're told what's said here. */
  readonly subscribed?: true;
  /**
   * Set when the caller's token or grant doesn't include this public repository: it's read as a
   * visitor's, and nothing may be done here as the caller.
   */
  readonly visitor?: true;
  /** Set when whoever owns it has blocked the caller, or someone they act for: they read here, and change nothing. */
  readonly blocked?: true;
  /**
   * The payer's limits, counters and warnings, for an administrator; null for anyone else, or
   * when the payer's Tenant didn't answer (the view doesn't fail for it).
   */
  readonly usage: Usage.UsageAnswer | null;
  /**
   * For a fork, the repository its network grew from (GitHub's `source`): the network's id, which
   * is its first parent's repoId. Absent for a repository that isn't a fork.
   */
  readonly sourceId?: number;
  /**
   * The template whose files are on their way here, or didn't arrive: only for whoever can write here,
   * since the template may be one that others here can't read. Absent once the repository has a branch.
   */
  readonly starting?: Templates.Starting | undefined;
}

/** PATCH / takes any of these. */
interface RepoEdit {
  readonly name?: string | undefined;
  readonly description?: string | null | undefined;
  readonly homepage?: string | null | undefined;
  /** The whole list, replacing what was there, as GitHub's PUT /topics does. */
  readonly topics?: readonly string[] | undefined;
  readonly defaultBranch?: string | undefined;
  readonly visibility?: RepoVisibility | undefined;
  readonly settings?: Partial<RepoSettings> | undefined;
}

/** POST /transfer. Applied only while the owner is still `from`; the repository picks the next generation. */
interface RepoTransfer {
  readonly from: AccountId;
  readonly to: AccountId;
  readonly toTenant: AccountId;
  readonly reason: "user" | "retire";
}

/**
 * GET /transfer: what a person's move would leave behind here, for the confirmation to name.
 * People, teams and saved keys are counted where they're kept, the Tenant and the keys object.
 */
interface RepoLeftBehind {
  readonly hooks: number;
  readonly secrets: number;
  readonly variables: number;
  /** Branch rules that let someone skip them by name, which stops. */
  readonly bypassRules: number;
}

/** Why a ref moved (the gateway's ref_log `reason`). */
type RepoRefReason =
  | "push"
  | "merge"
  | "review"
  | "release"
  | "fork"
  /** Its project's code was brought from GitHub (githost#1180): nobody here made what it names. */
  | "github"
  | "suggestion"
  | "bypass"
  | "queue"
  | "restore";

/** One entry of the ref log: GET /log, acceptance's attributed record of ref updates. */
interface RepoRefUpdate {
  readonly seq: number;
  readonly ref: string;
  /**
   * The zero id for a created ref, and for a deleted one, `new` is the zero id. Either is null when a
   * later deletion or forced update (or this one) took it back and the reader can't write here:
   * rewriting is how people remove something, and the log isn't to point at it.
   */
  readonly old: Oid | null;
  readonly new: Oid | null;
  /** null for an update made for no one (a scheduled job's). */
  readonly by: RepoActor | null;
  /** Whether a person or an agent made it. */
  readonly kind: "user" | "agent";
  readonly reason: RepoRefReason;
  /** The push's validated `-o session=` URL (provenance), else null. */
  readonly session: string | null;
  /** An agent's chain, creator first, ending at a person; [] for a person. */
  readonly chain: readonly AccountId[];
  readonly at: Millis;
  /** Whether the tip this update replaced is still kept (GET /refs/kept): what to offer to restore. */
  readonly kept: boolean;
  /** Whether it replaced its old tip (a deletion or a forced update), kept still or not. */
  readonly replaced: boolean;
  /**
   * The pull request in the repository this was forked from that let its maker write here, where they
   * had no role ("Allow edits by maintainers"); absent for everyone else.
   */
  readonly through?: { readonly repoId: number; readonly number: number };
  /**
   * The first line of the message of the commit it moved to, where the update's writer knew it; absent where it
   * didn't, where `new` is null, and once a commit here was removed for good.
   */
  readonly title?: string | undefined;
  /** The newest pull request whose head is or was `new`; absent for none (GET /log newest first). */
  readonly pull?: number;
}

/**
 * What a refused request's body says, as `{ type, … }`. Not-found covers a repository the caller
 * may not read, so a front never decides visibility: it maps the type to GitHub's status.
 */
type RepoErrorType =
  /** 404: missing, deleting, or not readable by the caller. */
  | "not-found"
  /** 403: readable, but the caller lacks `need`. */
  | "forbidden"
  /** 422: `errors` names each field and what's wrong with it. */
  | "validation"
  /** 409: a stale head or base, a merge conflict, a name taken. */
  | "conflict"
  /** 403: the payer's plan has no room (a Tenant reservation refused). */
  | "over-limit"
  /** 400: a request this deploy can't read. */
  | "contract"
  /** 401: no claims, or claims this route doesn't accept. */
  | "unauthenticated"
  /** 401: an agent's seal names an older grant than its home Tenant holds: fetch a fresh seal, once. */
  | "grant-stale";
/** 401: an agent's grant has expired. */

interface RepoError {
  readonly type: RepoErrorType;
  readonly message: string;
  /** forbidden: the permission the caller lacks. */
  readonly need?: RepoPermission | undefined;
  /** validation: what's wrong, per field. */
  readonly errors?: readonly RepoFieldError[] | undefined;
}

interface RepoFieldError {
  readonly field: string;
  readonly code:
    | "missing"
    | "invalid"
    | "already_exists"
    | "too_long"
    | "unprocessable";
  readonly message?: string | undefined;
}

/**
 * The Repo Domain's loaded state, cached on the object after the first load (backend-types): what
 * outlives a unit of work, so never a directory Reads.
 */
interface RepoKept {
  readonly env: Env;
  readonly state: DurableObjectState;
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  /** The repository row: reassigned after writes that change it. */
  entity: RepoVal;
  /** Set while a queue message runs, for receivers that honor preemption. */
  activeStream: AbortController | undefined;
}

/**
 * One unit of work's context (a fetch, or an actor-queue message): the kept state, and ports whose
 * directory reads go through that unit's one Reads (packages/directory d1.ts). Made at the unit's
 * start (RepoDomain.initContext), passed down, and never kept past it.
 */
interface RepoContext extends RepoKept {
  /** The unit's one directory Reads: what its ports read the directory through, and its ops too. */
  readonly directory: Reads;
  /** The other Domains and stores the Repo calls, each through its typed client. */
  readonly ports: RepoPorts;
  /** A trial's hook asked for something that isn't a read, and nothing here is written (pushhooks-stop.ts). */
  readonly trial?: true | undefined;
}

/** What the Repo calls outside its own storage. Tests give fakes; the Worker gives the clients. */
interface RepoPorts {
  readonly tenant: Tenant.Port;
  readonly directory: Directory.Port;
  readonly inbox: Inbox.Port;
  readonly engine: Engine.Port;
  /** What a CI run does next, and which a push starts (the engine's planner). */
  readonly planner: PlanPort.Port;
  /** The CI jobs' containers, one each. */
  readonly jobs: JobsPort.Port;
  readonly forks: ForksPort.Port;
  /** The template a repository starts from (templates-ops.ts). Absent in tests that start from none. */
  readonly templates?: TemplatesPort.Port | undefined;
  /** The visibility beacon's purge (beacon.ts), for `repo/beacon-purge`. */
  readonly beacon: BeaconPort.Port;
  /** Cross-references to other repositories (issues-xref.ts): their ids, and telling them. */
  readonly crossRefs: CrossRefsPort.Port;
  /** Project items (project-items-ops.ts): telling a Project its item's issue changed. */
  readonly projectFacts: ProjectFactsPort.Port;
  /** Webhook deliveries' queue, and the names a delivery body carries (webhooks-port.ts). */
  readonly webhooks: WebhooksPort.Port;
  /** The hooks leaf (pushhooks-write.ts); absent: env's HooksService binding. */
  readonly hooks?: HooksService;
  /** Other repositories' objects, for a wiki's construction and sync; absent: env's (wiki-port.ts). */
  readonly wikis?: Wiki.Port | undefined;
  /** Where a hook's `$.start` goes (pushhooks-start.ts); absent: env's ModStartQueue, which auth consumes. */
  readonly starts?: RepoStartsPort;
  /** Where the runs of hooks that may call out go (pushhooks-runs.ts); absent: env's ModRunsQueue. */
  readonly modRuns?: RepoModRunsPort;
  /** Where what's done on an agent's pull request is told (pulls-told.ts); absent: env's WakeQueue, which auth consumes. */
  readonly told?: { send(message: Inbound.PullMessage): Promise<void> };
}

/** One send of runs, at most a queue's 100 (githost-mod-runs). */
interface RepoModRunsPort {
  send(runs: readonly RunMessage[]): Promise<void>;
}

/** A hook's start, or an assignment's, for auth to check at the agent (githost-mod-start). */
interface RepoStartsPort {
  send(
    message: Inbound.ModStartMessage | Inbound.AssignStartMessage,
  ): Promise<void>;
}

/** For ops inside the Domain: the context, and who is asking (undefined: anonymous, or queued work). */
interface RepoContextAccess {
  readonly context: RepoContext;
  readonly claims: Claims | undefined;
  /** The issuer of `claims`, which service-claim routes check. */
  readonly iss: IssuerName | undefined;
  /** The run the caller says it writes from (run.ts), for an agent whose credential is no session's. */
  readonly run?: string | undefined;
  /** A push's start and commit only: the SHA-256 (hex) of the claim token, which the commit may present late. */
  readonly sealHash?: string;
}

/** `POST /repos`'s body, RepoService's create (parseCreate reads it). */
interface RepoCreateBody {
  readonly owner: { readonly id: number };
  readonly name: string;
  readonly visibility?: RepoVisibility | undefined;
  readonly description?: string | null | undefined;
  readonly homepage?: string | null | undefined;
  /** Settings that differ from the defaults. */
  readonly settings?: Partial<RepoSettings> | undefined;
  /** Start it from a template's files, which arrive after it's made (templates-ops.ts). */
  readonly template?: Templates.Ask | undefined;
  /** From a program's start alone (repo/program.ts): the press's act, which the audit entry joins. */
  readonly cause?: Audit.Cause | undefined;
}

/** What RepoService's create answers: 201. */
interface RepoCreated {
  readonly repoId: number;
  readonly name: string;
  readonly owner: { readonly id: number };
}

/** For callers outside: the namespace and the seal the call carries. */
interface RepoDomainAccess {
  readonly RepoDomain: DurableObjectNamespace;
  readonly token: string | undefined;
}

/** Whether the repository is going with it, or isn't its. */
interface RepoOrgRemovedAnswer {
  readonly answer: "going" | "not-its";
}

export type {
  RepoOrgRemovedAnswer as OrgRemovedAnswer,
  RepoContext as Context,
  RepoKept as Kept,
  RepoPorts as Ports,
  RepoStartsPort as StartsPort,
  RepoContextAccess as ContextAccess,
  RepoDomainAccess as DomainAccess,
  AccountId,
  Millis,
  Oid,
  RepoActor as Actor,
  RepoAuthor as Author,
  RepoOutsider as Outsider,
  RepoVersioned as Versioned,
  RepoPage as Page,
  RepoWithheld as Withheld,
  RepoPageParams as PageParams,
  RepoVisibility as Visibility,
  RepoState as State,
  RepoRef as Ref,
  RepoDef as Def,
  RepoVal as Val,
  RepoSettings as Settings,
  RepoPermission as Permission,
  RepoView as View,
  RepoEdit as Edit,
  RepoTransfer as Transfer,
  RepoLeftBehind as LeftBehind,
  RepoRefUpdate as RefUpdate,
  RepoRefReason as RefReason,
  RepoErrorType as ErrorType,
  RepoError as Error,
  RepoFieldError as FieldError,
  RepoCreateBody as CreateBody,
  RepoCreated as Created,
};
export { MAX_PAGE };
