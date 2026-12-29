// An environment's variables (githost#420), GitHub's /environments/:name/variables: settings that aren't
// secret, as the repository's own (ci-secrets-ops.ts, whose rules they share), given to the jobs its
// secrets are given to and no others. What a run is planned with never has them, as on GitHub: a job is
// ready, and its environment named, before it has met that environment's rules.
import { HttpError } from "@githost/lib/http-error";
import * as AuditActs from "../audit/audit-acts.ts";
import { MAX_VARIABLES } from "../deployments/deployments-routes.ts";
import type { Role } from "../repo/actions.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import type * as Plans from "./ci-plans.ts";
import { changeable, environmentOf } from "./ci-environment-values.ts";
import * as CiEnvironmentVariablesSql from "./ci-environment-variables-sql.ts";
import * as CiReviewsSql from "./ci-reviews-sql.ts";
import * as CiSecretsOps from "./ci-secrets-ops.ts";

/** Most bytes of all of one environment's (ours, the repository's own cap): what a job is sent is bounded. */
const MAX_VARIABLES_TOTAL = CiSecretsOps.MAX_VARIABLES_TOTAL;
/** Most names of each kind that `held` answers, over every environment. */
const MAX_NAMES = 1000;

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
): Ci.Variables {
  const { sql } = context;
  const { environmentId } = environmentOf(context, environment);
  return {
    totalCount: CiEnvironmentVariablesSql.count(sql, environmentId),
    variables: CiEnvironmentVariablesSql.selectAll(
      sql,
      environmentId,
      limit,
      offset,
    ),
  };
}

function get(
  context: Repo.Context,
  environment: string,
  rawName: string,
): Ci.VariableVal {
  return (
    CiEnvironmentVariablesSql.select(
      context.sql,
      environmentOf(context, environment).environmentId,
      CiSecretsOps.nameOf(rawName, "variable"),
    ) ?? notFound("variable")
  );
}

/** A create (`rawName` undefined) or an update, by someone whose role here is `role`, as the repository's (CiSecretsOps.writeVariable). */
function put(
  access: Repo.ContextAccess,
  role: Role,
  environment: string,
  rawName: string | undefined,
  write: Ci.VariableWrite,
  now: number,
): void {
  const { context } = access;
  const { sql } = context;
  const by = CiSecretsOps.byOf(access);
  AuditActs.byCaller(access, { now }, () => {
    const env = changeable(context, environment, role);
    const { environmentId } = env;
    CiSecretsOps.writeVariable(
      {
        select: (name) =>
          CiEnvironmentVariablesSql.select(sql, environmentId, name),
        count: () => CiEnvironmentVariablesSql.count(sql, environmentId),
        bytesBesides: (name) =>
          CiEnvironmentVariablesSql.bytesBesides(sql, environmentId, name),
        insert: (name, value) =>
          CiEnvironmentVariablesSql.insert(sql, env, name, value, { now, by }),
        update: (name, to, value) =>
          CiEnvironmentVariablesSql.update(
            sql,
            environmentId,
            name,
            to,
            value,
            { now, by },
          ),
        whose: "environment",
        most: MAX_VARIABLES,
        mostBytes: MAX_VARIABLES_TOTAL,
      },
      rawName,
      write,
    );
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
  const name = CiSecretsOps.nameOf(rawName, "variable");
  const gone = AuditActs.byCaller(access, { now }, () =>
    CiEnvironmentVariablesSql.remove(
      context.sql,
      changeable(context, environment, role).environmentId,
      name,
    ),
  );
  if (!gone) notFound("variable");
}

/**
 * The variables of the environment whose rules a job met. None where there was no environment of the name;
 * a run that's given no secrets is given none of these either, which its caller asks (ci-pump-ops.ts).
 */
const varsFor = (
  context: Repo.Context,
  { id }: Plans.Environment,
): Readonly<Record<string, string>> =>
  id === undefined
    ? {}
    : Object.fromEntries(
        CiEnvironmentVariablesSql.selectAll(
          context.sql,
          id,
          MAX_VARIABLES,
          0,
        ).map((v) => [v.name, v.value]),
      );

/** What each environment holds, by name: its secrets' and its variables' names, those with neither left out. */
function held(context: Repo.Context): Ci.EnvironmentsHeld {
  const { sql } = context;
  const secrets = CiReviewsSql.selectSecretNames(sql, MAX_NAMES + 1);
  const variables = CiEnvironmentVariablesSql.selectNames(sql, MAX_NAMES + 1);
  const by = new Map<string, { secrets: string[]; variables: string[] }>();
  const of = (environment: string) => {
    const had = by.get(environment);
    if (had !== undefined) return had;
    const made = { secrets: [], variables: [] };
    by.set(environment, made);
    return made;
  };
  for (const x of secrets.slice(0, MAX_NAMES))
    of(x.environment).secrets.push(x.name);
  for (const x of variables.slice(0, MAX_NAMES))
    of(x.environment).variables.push(x.name);
  return {
    environments: [...by]
      .map(([name, its]) => ({ name, ...its }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    more: secrets.length > MAX_NAMES || variables.length > MAX_NAMES,
  };
}

export { get, held, list, put, remove, varsFor };
