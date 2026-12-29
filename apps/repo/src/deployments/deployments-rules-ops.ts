// An environment's rules (githost#579): who approves a job that deploys there, how long it waits, and
// which branches and tags may. An administrator sets them, a person or an agent (members:admin), and
// each change is in the audit log with what it replaced (migration deployments 0005). What a job makes
// of them is ci's (ci-reviews-ops.ts), which looks again at each job waiting here in the same
// transaction.
//
// Bounds: can()'s call, and one more, the reviewers' roles, when a PUT names someone new.
import * as SavedNamesMark from "../saved-names/saved-names-mark.ts";
import { HttpError } from "@githost/lib/http-error";
import * as AuditActs from "../audit/audit-acts.ts";
import * as CiReviewsOps from "../ci/ci-reviews-ops.ts";
import * as CiEnvironmentVariablesSql from "../ci/ci-environment-variables-sql.ts";
import * as CiReviewsSql from "../ci/ci-reviews-sql.ts";
import { can } from "../repo/can.ts";
import { validPattern } from "../repo/patterns.ts";
import type * as Repo from "../repo/repo.ts";
import * as DeploymentsSql from "./deployments-sql.ts";
import type * as Deployments from "./deployments.ts";
import {
  MAX_REF_POLICIES,
  MAX_REVIEWERS,
  MAX_WAIT_MINUTES,
} from "./deployments.ts";

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};
const notFound = (): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "Not Found",
  });
};

const same = (a: Deployments.Reviewer, b: Deployments.Reviewer): boolean =>
  a.kind === b.kind && a.id === b.id;

/** 422 for a reviewer who couldn't approve: an account with no role here. One already named may stay. */
async function checkReviewers(
  access: Repo.ContextAccess,
  named: readonly Deployments.Reviewer[],
  had: readonly Deployments.Reviewer[],
): Promise<void> {
  const { ports, entity } = access.context;
  const accounts = named
    .filter((r) => r.kind === "account" && !had.some((h) => same(h, r)))
    .map((r) => r.id);
  if (accounts.length === 0) return;
  const { roles } = await ports.tenant.roles(entity.tenantId, {
    repos: [entity.repoId],
    accounts,
    people: true,
    // A role of their own: anyone at all reads a public repository.
    granted: true,
  });
  const missing = accounts.filter(
    (id) => !roles.some((r) => r.accountId === id),
  );
  if (missing.length > 0)
    invalid(
      "reviewers: " +
        missing.map((id) => "account " + String(id)).join(", ") +
        " can't read this repository, so give them a role here first",
    );
}

/** Set `env`'s rules, and look again at the jobs that wait there. In the caller's transaction. */
function change(
  access: Repo.ContextAccess,
  env: Deployments.EnvironmentVal,
  rules: Deployments.EnvironmentRules,
  now: number,
): Deployments.EnvironmentVal {
  const { sql } = access.context;
  const after = DeploymentsSql.setRules(sql, env, rules, now);
  if (JSON.stringify(after.rules) !== JSON.stringify(env.rules))
    CiReviewsOps.rulesChanged(sql, env.environmentId, false, now);
  return after;
}

/** `refs` with `policy` too, or refused. */
function withRef(
  refs: Deployments.RefPolicies,
  policy: Deployments.RefPolicyPut,
): Deployments.RefPolicies {
  if (refs.policies.length >= MAX_REF_POLICIES)
    invalid("at most " + String(MAX_REF_POLICIES) + " names and patterns");
  return {
    policies: [...refs.policies, checked(refs, policy, refs.next)],
    next: refs.next + 1,
  };
}

/** `PUT /environments/:name`: the environment, made if it's new, with these rules (≤ 2 calls). */
async function putRules(
  access: Repo.ContextAccess,
  name: string,
  put: Deployments.EnvironmentPut,
  now: number,
): Promise<Deployments.EnvironmentVal> {
  const { sql, entity } = access.context;
  await can(access, "members:admin");
  const { waitMinutes, preventSelfReview, reviewers } = put;
  if (
    !Number.isSafeInteger(waitMinutes) ||
    waitMinutes < 0 ||
    waitMinutes > MAX_WAIT_MINUTES
  )
    invalid(
      "wait_timer is a whole number of minutes, 0 to " +
        String(MAX_WAIT_MINUTES),
    );
  if (reviewers.length > MAX_REVIEWERS)
    invalid("at most " + String(MAX_REVIEWERS) + " reviewers");
  if (reviewers.some((r, i) => reviewers.findIndex((x) => same(x, r)) !== i))
    invalid("reviewers names someone twice");
  await checkReviewers(
    access,
    reviewers,
    DeploymentsSql.selectEnvironment(sql, name)?.rules.reviewers ?? [],
  );
  return AuditActs.byCaller(access, { now }, () => {
    const env = DeploymentsSql.ensureEnvironment(sql, entity.repoId, name, now);
    const had = env.rules.refs;
    const kept =
      had === null || had === "protected" ? { policies: [], next: 1 } : had;
    const refs =
      put.refs === null || put.refs === "protected"
        ? put.refs
        : put.refs === "patterns"
          ? kept
          : withRef(kept, put.refs);
    return change(
      access,
      env,
      { waitMinutes, preventSelfReview, reviewers, refs },
      now,
    );
  });
}

/** Change the names and patterns that may deploy to `name`, as `edit` says. */
async function editRefs(
  access: Repo.ContextAccess,
  name: string,
  edit: (refs: Deployments.RefPolicies) => Deployments.RefPolicies,
  now: number,
): Promise<Deployments.EnvironmentVal> {
  const { sql } = access.context;
  await can(access, "members:admin");
  return AuditActs.byCaller(access, { now }, () => {
    const env = DeploymentsSql.selectEnvironment(sql, name) ?? notFound();
    const { refs } = env.rules;
    if (refs === null || refs === "protected")
      return invalid(
        "this environment isn't kept to names and patterns: set deployment_branch_policy's custom_branch_policies first",
      );
    return change(access, env, { ...env.rules, refs: edit(refs) }, now);
  });
}

/** `policy` as it's kept, unless it can't be one or another says the same. */
function checked(
  refs: Deployments.RefPolicies,
  policy: Deployments.RefPolicyPut,
  id: number,
): Deployments.RefPolicy {
  const { name, type } = policy;
  if (!validPattern(name))
    invalid("name is a branch's or a tag's name, or a pattern of them");
  if (type === "tag" && name.startsWith("refs/"))
    invalid("a tag's name goes without refs/tags/");
  if (
    refs.policies.some((p) => p.id !== id && p.name === name && p.type === type)
  )
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: name + " may deploy here already",
    });
  return { id, name, type };
}

/** `POST /environments/:name/refs`. */
const addRef = (
  access: Repo.ContextAccess,
  name: string,
  policy: Deployments.RefPolicyPut,
  now: number,
): Promise<Deployments.EnvironmentVal> =>
  editRefs(access, name, (refs) => withRef(refs, policy), now);

/** `PUT /environments/:name/refs/:id`: another name; its type stays. */
const renameRef = (
  access: Repo.ContextAccess,
  name: string,
  id: number,
  to: string,
  now: number,
): Promise<Deployments.EnvironmentVal> =>
  editRefs(
    access,
    name,
    (refs) => {
      const { type } = refs.policies.find((p) => p.id === id) ?? notFound();
      const after = checked(refs, { name: to, type }, id);
      return {
        ...refs,
        policies: refs.policies.map((p) => (p.id === id ? after : p)),
      };
    },
    now,
  );

/** `DELETE /environments/:name/refs/:id`. */
const removeRef = (
  access: Repo.ContextAccess,
  name: string,
  id: number,
  now: number,
): Promise<Deployments.EnvironmentVal> =>
  editRefs(
    access,
    name,
    (refs) => {
      if (!refs.policies.some((p) => p.id === id)) notFound();
      return { ...refs, policies: refs.policies.filter((p) => p.id !== id) };
    },
    now,
  );

/**
 * `DELETE /environments/:name`: the environment goes, with its rules, secrets and variables; its deployments stay,
 * and a new deployment to it makes it again with none of them. A job that waits there fails, rather than
 * deploy to one that asks for nothing.
 */
async function remove(
  access: Repo.ContextAccess,
  name: string,
  now: number,
): Promise<void> {
  const { sql } = access.context;
  await can(access, "members:admin");
  AuditActs.byCaller(access, { now }, () => {
    const { environmentId } =
      DeploymentsSql.deleteEnvironment(sql, name) ?? notFound();
    CiReviewsOps.rulesChanged(sql, environmentId, true, now);
    if (CiReviewsSql.countSecrets(sql, environmentId) > 0)
      SavedNamesMark.changed(sql);
    CiReviewsSql.deleteSecrets(sql, environmentId);
    CiEnvironmentVariablesSql.removeAll(sql, environmentId);
  });
}

export { addRef, putRules, remove, removeRef, renameRef };
