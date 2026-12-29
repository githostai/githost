// An environment's secrets (githost#579), GitHub's /environments/:name/secrets: as the repository's own
// (ci-secrets-ops.ts, whose key and seal they share), but given only to a job that names the
// environment and has met its rules. Without them an approval would guard nothing: whoever changes a
// workflow could take its `environment:` out and still have the key it deploys with.
import { HttpError } from "@githost/lib/http-error";
import * as AuditActs from "../audit/audit-acts.ts";
import { MAX_SECRETS } from "../deployments/deployments-routes.ts";
import type { Role } from "../repo/actions.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import type * as Plans from "./ci-plans.ts";
import * as SavedNamesMark from "../saved-names/saved-names-mark.ts";
import { changeable, environmentOf } from "./ci-environment-values.ts";
import * as CiReviewsSql from "./ci-reviews-sql.ts";
import * as CiSecretsOps from "./ci-secrets-ops.ts";

const notFound = (what: string): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: what + " not found",
  });
};

function list(
  context: Repo.Context,
  environment: string,
  limit: number,
  offset: number,
): Ci.Secrets {
  const { sql } = context;
  const { environmentId } = environmentOf(context, environment);
  return {
    totalCount: CiReviewsSql.countSecrets(sql, environmentId),
    secrets: CiReviewsSql.selectSecrets(sql, environmentId, limit, offset),
  };
}

function get(
  context: Repo.Context,
  environment: string,
  rawName: string,
): Ci.SecretVal {
  return (
    CiReviewsSql.selectSecret(
      context.sql,
      environmentOf(context, environment).environmentId,
      CiSecretsOps.nameOf(rawName, "secret"),
    ) ?? notFound("secret")
  );
}

/** PUT, by someone whose role here is `role`: kept sealed. `created` when it's new. 422 past MAX_SECRETS or a secret's bytes. */
async function put(
  access: Repo.ContextAccess,
  role: Role,
  environment: string,
  rawName: string,
  body: Ci.SecretPut,
  now: number,
): Promise<{ readonly created: boolean }> {
  const { context } = access;
  const { sql } = context;
  changeable(context, environment, role);
  const { name, sealed } = await CiSecretsOps.sealedPut(context, rawName, body);
  return AuditActs.byCaller(access, { now }, () => {
    // Read again after that: it may have been given rules, or deleted and made anew, meanwhile.
    const env = changeable(context, environment, role);
    const had =
      CiReviewsSql.selectSecret(sql, env.environmentId, name) !== undefined;
    if (
      !had &&
      CiReviewsSql.countSecrets(sql, env.environmentId) >= MAX_SECRETS
    )
      throw new HttpError({
        status: 422,
        type: "validation",
        message: "at most " + String(MAX_SECRETS) + " secrets per environment",
      });
    CiReviewsSql.putSecret(sql, env, name, sealed, {
      now,
      by: CiSecretsOps.byOf(access),
    });
    SavedNamesMark.changed(sql);
    return { created: !had };
  });
}

function remove(
  access: Repo.ContextAccess,
  role: Role,
  environment: string,
  rawName: string,
  now: number,
): void {
  const { context } = access;
  const name = CiSecretsOps.nameOf(rawName, "secret");
  const gone = AuditActs.byCaller(access, { now }, () => {
    const { environmentId } = changeable(context, environment, role);
    const had = CiReviewsSql.deleteSecret(context.sql, environmentId, name);
    if (had) SavedNamesMark.changed(context.sql);
    return had;
  });
  if (!gone) notFound("secret");
}

/** The secrets a job names of the environment whose rules it met, opened. */
const secretsFor = async (
  context: Repo.Context,
  { id, secrets }: Plans.Environment,
): Promise<Readonly<Record<string, string>>> =>
  id === undefined
    ? {}
    : CiSecretsOps.openedOf(
        context,
        CiReviewsSql.selectSealed(context.sql, id, MAX_SECRETS),
        secrets,
      );

export { get, list, put, remove, secretsFor };
