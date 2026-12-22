// Deployments, their statuses and environments (docs/api/repositories.md "Deployments"): GitHub's
// `/repos/:owner/:repo/deployments…` and `/environments…`. The Repo object holds them and decides
// who may (deployments:read, deployments:write; an environment's PUT and DELETE, an administrator);
// rest resolves the names and shapes Repo's values as GitHub's.

import { repoByName, type DirectoryRepo } from "@githost/directory/read";
import {
  approvalsShape,
  deploymentShape,
  deploymentStatusShape,
  environmentShape,
  pendingDeploymentShape,
  refPolicyShape,
} from "@githost/github-shapes/deployments";
import type { Shaping } from "@githost/github-shapes/people";
import type { Account } from "@githost/github-shapes/users";
import { decideReviews, getReviews } from "@githost/repo/ci-client";
import type * as Ci from "@githost/repo/ci";
import {
  addRef,
  createDeployment as createDeploymentAt,
  createStatus as createStatusAt,
  deleteDeployment as deleteDeploymentAt,
  deleteEnvironment as deleteEnvironmentAt,
  getDeployment as getDeploymentAt,
  getEnvironment as getEnvironmentAt,
  getStatus as getStatusAt,
  listDeployments as listDeploymentsAt,
  listEnvironments as listEnvironmentsAt,
  listStatuses as listStatusesAt,
  putEnvironment as putEnvironmentAt,
  removeRef,
  renameRef,
} from "@githost/repo/deployments-client";
import type * as Deployments from "@githost/repo/deployments";
import {
  count,
  flag,
  invalid,
  oneOf,
  record,
  text,
  texts,
  type Body,
} from "./body.ts";
import type { Deps } from "./deps.ts";
import {
  credentialed,
  type Names,
  namesAfter,
  namesOf,
  notFound,
} from "./names.ts";
import {
  cursorOf,
  idKeyOf,
  spanOf,
  type Page,
  type PageQuery,
} from "./page.ts";
import { teamsSeen } from "./teams.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  listDeployments: 3,
  getDeployment: 3,
  createDeployment: 3,
  deleteDeployment: 2,
  listStatuses: 3,
  getStatus: 3,
  createStatus: 3,
  listEnvironments: 4,
  getEnvironment: 4,
  putEnvironment: 4,
  deleteEnvironment: 2,
  refPolicies: 2,
  pendingDeployments: 4,
  reviewDeployments: 2,
  approvals: 3,
} as const;

export type { Body } from "./body.ts";

/** GitHub's deployment status states. */
const STATES = [
  "error",
  "failure",
  "inactive",
  "in_progress",
  "queued",
  "pending",
  "success",
] as const satisfies readonly Deployments.State[];

/** The filters GitHub's list takes. */
export interface DeploymentFilter {
  readonly sha?: string | undefined;
  readonly ref?: string | undefined;
  readonly task?: string | undefined;
  readonly environment?: string | undefined;
}

async function repoNamed(
  deps: Deps,
  owner: string,
  name: string,
): Promise<DirectoryRepo> {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  return d;
}

function shapingOf(deps: Deps, d: DirectoryRepo, names: Names): Shaping {
  return {
    origin: deps.origin,
    repo: { id: d.id, owner: d.owner, name: d.name },
    people: (id: number): Account =>
      names.accounts.get(id) ?? { id, login: "ghost", type: "User" },
  };
}

/**
 * The names environments' reviewers go by: accounts from the directory (1), and teams from the
 * organization as the caller sees them (at most 1).
 */
async function reviewersNamed(
  deps: Deps,
  d: DirectoryRepo,
  environments: readonly Deployments.EnvironmentVal[],
) {
  const of = (kind: Deployments.Reviewer["kind"]): number[] =>
    environments.flatMap((e) =>
      e.rules.reviewers.filter((r) => r.kind === kind).map((r) => r.id),
    );
  const [names, teams] = await Promise.all([
    namesOf(deps, [], of("account")),
    teamsSeen(deps, d, of("team")),
  ]);
  return {
    s: shapingOf(deps, d, names),
    seen: { ownerId: d.ownerId, teams },
  };
}

async function shapeEnvironment(
  deps: Deps,
  d: DirectoryRepo,
  e: Deployments.EnvironmentVal,
) {
  const { s, seen } = await reviewersNamed(deps, d, [e]);
  return environmentShape(s, e, seen);
}

async function shapeDeployment(
  deps: Deps,
  d: DirectoryRepo,
  v: Deployments.Val,
  /** namesAfter for a write's answer. */
  named: typeof namesOf = namesOf,
) {
  const names = await named(deps, [], [v.creator.accountId]);
  return deploymentShape(shapingOf(deps, d, names), v);
}

async function shapeStatus(
  deps: Deps,
  d: DirectoryRepo,
  v: Deployments.StatusVal,
  /** namesAfter for a write's answer. */
  named: typeof namesOf = namesOf,
) {
  const names = await named(deps, [], [v.creator.accountId]);
  return deploymentStatusShape(shapingOf(deps, d, names), v);
}

/** A page's next, from the Repo's id cursor. */
function nextOf(next: string | null): string | null {
  const n = next === null ? NaN : Number(next);
  return Number.isSafeInteger(n) ? cursorOf("id", n) : null;
}

/**
 * `GET /repos/:owner/:repo/deployments?sha&ref&task&environment`: newest first, Link's next on the
 * id. Calls: the repository (1), the Repo's page (1), the people (1).
 */
export async function listDeployments(
  deps: Deps,
  owner: string,
  name: string,
  filter: DeploymentFilter,
  q: PageQuery,
): Promise<Page<ReturnType<typeof deploymentShape>>> {
  const { limit, skip } = spanOf(q);
  const before = idKeyOf(q);
  const d = await repoNamed(deps, owner, name);
  const page = await listDeploymentsAt(deps.collab, d.id, {
    ...filter,
    before: before === 0 ? undefined : before,
    limit,
    skip,
  });
  const names = await namesOf(
    deps,
    [],
    page.items.map((v) => v.creator.accountId),
  );
  const s = shapingOf(deps, d, names);
  return {
    items: page.items.map((v) => deploymentShape(s, v)),
    next: nextOf(page.next),
  };
}

/** `GET /repos/:owner/:repo/deployments/:id`. Calls: 3. */
export async function getDeployment(
  deps: Deps,
  owner: string,
  name: string,
  deploymentId: number,
) {
  const d = await repoNamed(deps, owner, name);
  return await shapeDeployment(
    deps,
    d,
    await getDeploymentAt(deps.collab, d.id, deploymentId),
  );
}

/** GitHub's payload: an object, or a string. */
function payloadOf(b: Body): Deployments.Payload | undefined {
  const v = b["payload"];
  if (v === undefined || v === null) return undefined;
  if (typeof v === "string") return v;
  if (typeof v === "object" && !Array.isArray(v)) return { ...v };
  throw invalid("payload must be an object or a string");
}

/**
 * `POST /repos/:owner/:repo/deployments {ref, task?, auto_merge?, required_contexts?, payload?,
 * environment?, description?, transient_environment?, production_environment?}`: 201. auto_merge is
 * taken and never merges (docs/api). Calls: 3.
 */
export async function createDeployment(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
) {
  credentialed(deps);
  const ref = text(b, "ref");
  if (ref === undefined || ref === "") throw invalid("ref is required");
  const d = await repoNamed(deps, owner, name);
  const made = await createDeploymentAt(deps.collab, d.id, {
    ref,
    task: text(b, "task"),
    autoMerge: flag(b, "auto_merge"),
    requiredContexts: texts(b, "required_contexts"),
    payload: payloadOf(b),
    environment: text(b, "environment"),
    description: b["description"] === null ? null : text(b, "description"),
    transientEnvironment: flag(b, "transient_environment"),
    productionEnvironment: flag(b, "production_environment"),
  });
  return await shapeDeployment(deps, d, made, namesAfter);
}

/** `DELETE /repos/:owner/:repo/deployments/:id`: 204. Calls: 2. */
export async function deleteDeployment(
  deps: Deps,
  owner: string,
  name: string,
  deploymentId: number,
): Promise<void> {
  credentialed(deps);
  const d = await repoNamed(deps, owner, name);
  await deleteDeploymentAt(deps.collab, d.id, deploymentId);
}

/** `GET /repos/:owner/:repo/deployments/:id/statuses`: newest first. Calls: 3. */
export async function listStatuses(
  deps: Deps,
  owner: string,
  name: string,
  deploymentId: number,
  q: PageQuery,
): Promise<Page<ReturnType<typeof deploymentStatusShape>>> {
  const { limit, skip } = spanOf(q);
  const before = idKeyOf(q);
  const d = await repoNamed(deps, owner, name);
  const page = await listStatusesAt(deps.collab, d.id, deploymentId, {
    before: before === 0 ? undefined : before,
    limit,
    skip,
  });
  const names = await namesOf(
    deps,
    [],
    page.items.map((v) => v.creator.accountId),
  );
  const s = shapingOf(deps, d, names);
  return {
    items: page.items.map((v) => deploymentStatusShape(s, v)),
    next: nextOf(page.next),
  };
}

/** `GET /repos/:owner/:repo/deployments/:id/statuses/:status_id`. Calls: 3. */
export async function getStatus(
  deps: Deps,
  owner: string,
  name: string,
  deploymentId: number,
  statusId: number,
) {
  const d = await repoNamed(deps, owner, name);
  return await shapeStatus(
    deps,
    d,
    await getStatusAt(deps.collab, d.id, deploymentId, statusId),
  );
}

/**
 * `POST /repos/:owner/:repo/deployments/:id/statuses {state, target_url?, log_url?, description?,
 * environment?, environment_url?, auto_inactive?}`: 201. Calls: 3.
 */
export async function createStatus(
  deps: Deps,
  owner: string,
  name: string,
  deploymentId: number,
  b: Body,
) {
  credentialed(deps);
  const state = oneOf(b, "state", STATES);
  if (state === undefined) throw invalid("state is required");
  const d = await repoNamed(deps, owner, name);
  const made = await createStatusAt(deps.collab, d.id, deploymentId, {
    state,
    targetUrl: text(b, "target_url"),
    logUrl: text(b, "log_url"),
    description: text(b, "description"),
    environment: text(b, "environment"),
    environmentUrl: text(b, "environment_url"),
    autoInactive: flag(b, "auto_inactive"),
  });
  return await shapeStatus(deps, d, made, namesAfter);
}

/**
 * `GET /repos/:owner/:repo/environments`: GitHub's `{total_count, environments}`, by name, paged
 * by page and per_page. Calls: the repository (1), the Repo (1), the reviewers' names (≤ 2).
 */
export async function listEnvironments(
  deps: Deps,
  owner: string,
  name: string,
  q: PageQuery,
) {
  const { limit, skip } = spanOf(q);
  const d = await repoNamed(deps, owner, name);
  const page = await listEnvironmentsAt(deps.collab, d.id, { limit, skip });
  const { s, seen } = await reviewersNamed(deps, d, page.items);
  return {
    total_count: page.total,
    environments: page.items.map((e) => environmentShape(s, e, seen)),
  };
}

/** `GET /repos/:owner/:repo/environments/:name`. Calls: 4. */
export async function getEnvironment(
  deps: Deps,
  owner: string,
  name: string,
  environment: string,
) {
  const d = await repoNamed(deps, owner, name);
  return await shapeEnvironment(
    deps,
    d,
    await getEnvironmentAt(deps.collab, d.id, environment),
  );
}

/** A PUT's `reviewers`: GitHub's `{type: "User" | "Team", id}`, an agent being a User here. */
function reviewersOf(b: Body): Deployments.Reviewer[] {
  const v = b["reviewers"];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw invalid("reviewers must be a list");
  return v.map((x: unknown) => {
    const one: Body = typeof x === "object" && x !== null ? { ...x } : {};
    const type = oneOf(one, "type", ["User", "Team"]);
    const id = count(one, "id");
    if (type === undefined || id === undefined)
      throw invalid('reviewers are each {"type": "User" or "Team", "id"}');
    return { kind: type === "Team" ? "team" : "account", id };
  });
}

/** A PUT's `deployment_branch_policy`: GitHub's two flags, of which exactly one is true; null for any. */
function refsOf(b: Body): Deployments.EnvironmentPut["refs"] {
  const policy = record(b, "deployment_branch_policy");
  if (policy === undefined) return null;
  const isProtected = flag(policy, "protected_branches") === true;
  if (isProtected === (flag(policy, "custom_branch_policies") === true))
    throw invalid(
      "deployment_branch_policy: one of protected_branches and custom_branch_policies is true, and the other false",
    );
  return isProtected ? "protected" : "patterns";
}

/**
 * `PUT /repos/:owner/:repo/environments/:name {wait_timer?, prevent_self_review?, reviewers?,
 * deployment_branch_policy?}`: the environment made or updated, its rules whole: one that's left out is
 * taken off, as on GitHub. Calls: 4.
 */
export async function putEnvironment(
  deps: Deps,
  owner: string,
  name: string,
  environment: string,
  b: Body,
) {
  credentialed(deps);
  const put: Deployments.EnvironmentPut = {
    waitMinutes: count(b, "wait_timer", 0) ?? 0,
    preventSelfReview: flag(b, "prevent_self_review") ?? false,
    reviewers: reviewersOf(b),
    refs: refsOf(b),
  };
  const d = await repoNamed(deps, owner, name);
  return await shapeEnvironment(
    deps,
    d,
    await putEnvironmentAt(deps.collab, d.id, environment, put),
  );
}

// ---- the names and patterns that may deploy to an environment ----

const policiesOf = (
  e: Deployments.EnvironmentVal,
): readonly Deployments.RefPolicy[] => {
  const { refs } = e.rules;
  return refs === null || refs === "protected" ? [] : refs.policies;
};

/** `GET …/environments/:name/deployment-branch-policies`: `{total_count, branch_policies}`. Calls: 2. */
export async function listRefPolicies(
  deps: Deps,
  owner: string,
  name: string,
  environment: string,
  q: PageQuery,
) {
  const { limit, skip } = spanOf(q);
  const d = await repoNamed(deps, owner, name);
  const all = policiesOf(
    await getEnvironmentAt(deps.collab, d.id, environment),
  );
  return {
    total_count: all.length,
    branch_policies: all.slice(skip, skip + limit).map(refPolicyShape),
  };
}

/** `GET …/deployment-branch-policies/:id`. Calls: 2. */
export async function getRefPolicy(
  deps: Deps,
  owner: string,
  name: string,
  environment: string,
  id: number,
) {
  const d = await repoNamed(deps, owner, name);
  const e = await getEnvironmentAt(deps.collab, d.id, environment);
  const found = policiesOf(e).find((p) => p.id === id);
  if (found === undefined) throw notFound();
  return refPolicyShape(found);
}

const policyName = (b: Body): string => {
  const name = text(b, "name");
  if (name === undefined || name === "") throw invalid("name is required");
  return name;
};

/** `POST …/deployment-branch-policies {name, type?}`: 200. Calls: 2. */
export async function addRefPolicy(
  deps: Deps,
  owner: string,
  name: string,
  environment: string,
  b: Body,
) {
  credentialed(deps);
  const policy = {
    name: policyName(b),
    type: oneOf(b, "type", ["branch", "tag"]) ?? "branch",
  };
  const d = await repoNamed(deps, owner, name);
  const e = await addRef(deps.collab, d.id, environment, policy);
  const made = policiesOf(e).at(-1);
  if (made === undefined) throw notFound();
  return refPolicyShape(made);
}

/** `PUT …/deployment-branch-policies/:id {name}`. Calls: 2. */
export async function renameRefPolicy(
  deps: Deps,
  owner: string,
  name: string,
  environment: string,
  id: number,
  b: Body,
) {
  credentialed(deps);
  const to = policyName(b);
  const d = await repoNamed(deps, owner, name);
  const e = await renameRef(deps.collab, d.id, environment, id, to);
  const found = policiesOf(e).find((p) => p.id === id);
  if (found === undefined) throw notFound();
  return refPolicyShape(found);
}

/** `DELETE …/deployment-branch-policies/:id`: 204. Calls: 2. */
export async function removeRefPolicy(
  deps: Deps,
  owner: string,
  name: string,
  environment: string,
  id: number,
): Promise<void> {
  credentialed(deps);
  const d = await repoNamed(deps, owner, name);
  await removeRef(deps.collab, d.id, environment, id);
}

// ---- a run's jobs that wait at environments ----

/**
 * `GET /repos/:owner/:repo/actions/runs/:id/pending_deployments`: the environments that jobs of the run
 * wait at. Calls: the repository (1), the Repo (1), the reviewers' names (≤ 2).
 */
export async function pendingDeployments(
  deps: Deps,
  owner: string,
  name: string,
  runId: number,
) {
  const d = await repoNamed(deps, owner, name);
  const { waiting } = await getReviews(deps.collab, d.id, runId);
  const { s, seen } = await reviewersNamed(
    deps,
    d,
    waiting.map((w) => w.environment),
  );
  return waiting.map((w) => pendingDeploymentShape(s, w, seen));
}

/** A list of ids that must be there. */
function idsOf(b: Body, key: string): readonly number[] {
  const v = b[key];
  if (!Array.isArray(v) || v.length === 0)
    throw invalid(key + " must be a list of ids");
  return v.map((id: unknown) => {
    if (typeof id !== "number" || !Number.isSafeInteger(id))
      throw invalid(key + " must be a list of ids");
    return id;
  });
}

/**
 * `POST …/pending_deployments {environment_ids, state, comment}`, and ours `job_ids`, to decide only
 * those jobs. GitHub answers the deployments; here each is made as its job goes, so there are none yet,
 * and the answer is always []. Calls: 2.
 */
export async function reviewDeployments(
  deps: Deps,
  owner: string,
  name: string,
  runId: number,
  b: Body,
): Promise<readonly []> {
  credentialed(deps);
  const state = oneOf(b, "state", ["approved", "rejected"]);
  if (state === undefined) throw invalid("state is required");
  const decision: Ci.ReviewDecision = {
    environments: idsOf(b, "environment_ids"),
    jobs: b["job_ids"] === undefined ? undefined : idsOf(b, "job_ids"),
    state,
    note: text(b, "comment") ?? "",
  };
  const d = await repoNamed(deps, owner, name);
  await decideReviews(deps.collab, d.id, runId, decision);
  return [];
}

/** `GET …/actions/runs/:id/approvals`: each approval and rejection. Calls: 3. */
export async function approvals(
  deps: Deps,
  owner: string,
  name: string,
  runId: number,
) {
  const d = await repoNamed(deps, owner, name);
  const { decided } = await getReviews(deps.collab, d.id, runId);
  const names = await namesOf(
    deps,
    [],
    decided.flatMap((r) => (r.by === null ? [] : [r.by.accountId])),
  );
  return approvalsShape(shapingOf(deps, d, names), decided);
}

/** `DELETE /repos/:owner/:repo/environments/:name`: 204. Calls: 2. */
export async function deleteEnvironment(
  deps: Deps,
  owner: string,
  name: string,
  environment: string,
): Promise<void> {
  credentialed(deps);
  const d = await repoNamed(deps, owner, name);
  await deleteEnvironmentAt(deps.collab, d.id, environment);
}
