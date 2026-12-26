// The deployments aspect's types: GitHub's deployments of a commit to an environment, their
// statuses, and the environments they name. Tables: environments, deployments, deployment_statuses.
// A deployment keeps its newest status's state, so a list, a page and "which is active" read one row
// each, as GitHub keeps the current state on the deployment.
import type * as Repo from "../repo/repo.ts";
import { MAX_STATUSES } from "./deployments-routes.ts";

/** GitHub's deployment status states. */
const STATES = [
  "error",
  "failure",
  "inactive",
  "in_progress",
  "queued",
  "pending",
  "success",
] as const;
type State = (typeof STATES)[number];

/** A name (an environment's, a task) at most this many characters, as GitHub's environments are. */
const MAX_NAME = 255;
/** A ref as written, at most. */
const MAX_REF = 255;
/** A deployment's description, at most. */
const MAX_DESCRIPTION = 1000;
/** A status's description, at most: GitHub's 140. */
const MAX_STATUS_DESCRIPTION = 140;
/** A URL a status names, at most. */
const MAX_URL = 2048;
/** A payload as JSON, at most, in UTF-16 code units. */
const MAX_PAYLOAD = 65_536;
/** At most this many required contexts named. */
const MAX_CONTEXTS = 100;
/** At most this many reviewers an environment (GitHub's). */
const MAX_REVIEWERS = 6;
/** The longest wait, in minutes: GitHub's 30 days. */
const MAX_WAIT_MINUTES = 43_200;
/** At most this many of an environment's ref policies. */
const MAX_REF_POLICIES = 100;
/** At most this many a page. */
const MAX_PAGE = 100;
/** At most this many commits asked about at once. */
const MAX_COMMITS = 10;

/** A payload as it came: a JSON object, or a string. */
type Payload = string | Readonly<Record<string, unknown>>;

interface DeploymentRef extends Repo.Ref {
  readonly deploymentId: number;
}

interface DeploymentVal extends DeploymentRef {
  readonly sha: Repo.Oid;
  readonly ref: string;
  readonly task: string;
  readonly payload: Payload;
  /** Where it is now: its newest status may have moved it. */
  readonly environment: string;
  readonly originalEnvironment: string;
  readonly description: string;
  readonly creator: Repo.Actor;
  readonly transient: boolean;
  readonly production: boolean;
  /** Its newest status's state; undefined before any status. */
  readonly state: State | undefined;
  /**
   * Who sent its newest status, whose word its address is: somebody through the API, or a workflow's job. A job's says
   * nobody's name, since whoever set the run going, or ran it again, didn't choose what it reports. Undefined before
   * any status, and where a release that didn't record it took the newest.
   */
  readonly said: "workflow" | Repo.Actor | undefined;
  /** Its newest status's environment_url; "" when none said one. */
  readonly environmentUrl: string;
  /** Its newest status's description; "" when none said one. */
  readonly statusDescription: string;
  /** Its newest status's log_url, or the one before's when the newest is inactive and names none; "" for none. */
  readonly logUrl: string;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
}

interface StatusRef extends DeploymentRef {
  readonly statusId: number;
}

interface StatusVal extends StatusRef {
  readonly state: State;
  readonly description: string;
  readonly environment: string;
  readonly targetUrl: string;
  readonly logUrl: string;
  readonly environmentUrl: string;
  readonly creator: Repo.Actor;
  readonly createdAt: Repo.Millis;
}

/** Someone who may approve a deployment: an account by its id, or a team of the owner's by its id. */
interface Reviewer {
  readonly kind: "account" | "team";
  readonly id: number;
}

/** A name or pattern (`main`, `release/*`) of the branches or the tags that may deploy. */
interface RefPolicy {
  /** Its number in the environment, for GitHub's API: never used again there. */
  readonly id: number;
  readonly name: string;
  readonly type: "branch" | "tag";
}

/** Only refs that match one of these; with none, nothing deploys there. */
interface RefPolicies {
  readonly policies: readonly RefPolicy[];
  /** The next one's number. */
  readonly next: number;
}

/** What an environment asks of a job before it deploys there (githost#579). */
interface EnvironmentRules {
  /** How long a job waits, from when it was ready to go. */
  readonly waitMinutes: number;
  /** Whoever set the run going, and their side, doesn't approve it. */
  readonly preventSelfReview: boolean;
  /** One of them approves each job; [] asks nobody. */
  readonly reviewers: readonly Reviewer[];
  /** The refs that may deploy: null, any; `protected`, those a branch rule matches. */
  readonly refs: "protected" | RefPolicies | null;
}

interface EnvironmentVal extends Repo.Ref {
  readonly environmentId: number;
  readonly name: string;
  readonly rules: EnvironmentRules;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
}

/** `POST /deployments`: GitHub's body, read at the edge. */
interface DeploymentCreate {
  /** A branch, a tag, either's full name, or a commit's 40-hex id. */
  readonly ref: string;
  readonly task?: string | undefined;
  /** Accepted as GitHub's; never merges here (docs/api: not yet). */
  readonly autoMerge?: boolean | undefined;
  /** Absent: every context at the commit must pass; [] checks none. */
  readonly requiredContexts?: readonly string[] | undefined;
  readonly payload?: Payload | undefined;
  readonly environment?: string | undefined;
  readonly description?: string | null | undefined;
  readonly transientEnvironment?: boolean | undefined;
  readonly productionEnvironment?: boolean | undefined;
}

/** `POST /deployments/:id/statuses`. */
interface StatusCreate {
  readonly state: State;
  readonly targetUrl?: string | undefined;
  readonly logUrl?: string | undefined;
  readonly description?: string | undefined;
  readonly environment?: string | undefined;
  readonly environmentUrl?: string | undefined;
  readonly autoInactive?: boolean | undefined;
}

/** `GET /deployments`: newest first, by id, narrowed by any of these. */
interface DeploymentListQuery {
  readonly sha?: string | undefined;
  /**
   * Of any of these commits, at most MAX_COMMITS, and at most `limit` of each: one answer with no next page, for whoever
   * asks where any of a pull request's commits went. The other filters are left aside.
   */
  readonly commits?: readonly string[] | undefined;
  readonly ref?: string | undefined;
  readonly task?: string | undefined;
  readonly environment?: string | undefined;
  /** Deployments with a smaller id than this; the first page when absent. */
  readonly before?: number | undefined;
  readonly limit?: number | undefined;
  readonly skip?: number | undefined;
}

/** `GET /deployments/:id/statuses`: newest first, by id. */
interface StatusListQuery {
  readonly before?: number | undefined;
  readonly limit?: number | undefined;
  readonly skip?: number | undefined;
}

/** `GET /environments`: by name. */
interface EnvironmentListQuery {
  readonly limit?: number | undefined;
  readonly skip?: number | undefined;
}

/** A page's span as the object reads it: its size, and how many to pass over first. */
interface Span {
  readonly limit: number;
  readonly skip: number;
}

/** `GET /environments`: a page by name, and how many there are. */
interface EnvironmentList {
  readonly items: readonly EnvironmentVal[];
  /** Each item's newest deployment, in the same order; null for one with none. */
  readonly newest: readonly (DeploymentVal | null)[];
  /** What still stands at each, in the same order, where the newest didn't succeed; null elsewhere, or for nothing. */
  readonly standing: readonly (DeploymentVal | null)[];
  readonly total: number;
}

/**
 * `PUT /environments/:name`: its rules from now on, whole, as GitHub's PUT is. `refs`: `patterns` keeps
 * the policies it has, none for one that had none. A policy is `patterns` with that one among them, so a job that waits
 * there is never looked at between the two (githost#1128). Others are changed one at a time.
 */
interface EnvironmentPut extends Omit<EnvironmentRules, "refs"> {
  readonly refs: "protected" | "patterns" | RefPolicyPut | null;
}

/** `POST /environments/:name/refs`. */
type RefPolicyPut = Omit<RefPolicy, "id">;

/** Whether a deployment in this state is active: it succeeded and nothing has replaced it. */
const isActive = (state: State | undefined): boolean => state === "success";

/**
 * Whether what was deployed has a commit. `before`: it's an earlier point of the same history, so it doesn't. `parted`:
 * each has what the other hasn't, as with a release cut on a branch of its own, and nobody can tell: a copy of the change
 * may be in it under another id.
 */
type Has = "has" | "before" | "parted";

/** Whether `deployed` has `commit`, by where their histories meet; null where they don't. */
const has = (commit: string, deployed: string, mergeBase: string | null): Has =>
  mergeBase === commit ? "has" : mergeBase === deployed ? "before" : "parted";

export type {
  DeploymentRef as Ref,
  DeploymentVal as Val,
  DeploymentCreate as Create,
  DeploymentListQuery as ListQuery,
  StatusRef,
  StatusVal,
  StatusCreate,
  StatusListQuery,
  EnvironmentVal,
  EnvironmentList,
  EnvironmentListQuery,
  EnvironmentPut,
  EnvironmentRules,
  Reviewer,
  RefPolicy,
  RefPolicyPut,
  RefPolicies,
  Payload,
  Span,
  State,
  Has,
};
export {
  STATES,
  MAX_NAME,
  MAX_REF,
  MAX_DESCRIPTION,
  MAX_STATUS_DESCRIPTION,
  MAX_URL,
  MAX_PAYLOAD,
  MAX_CONTEXTS,
  MAX_STATUSES,
  MAX_PAGE,
  MAX_COMMITS,
  MAX_REF_POLICIES,
  MAX_REVIEWERS,
  MAX_WAIT_MINUTES,
  isActive,
  has,
};
