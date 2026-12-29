// The environment whose secrets and variables a request reads or changes, and who may change them: whoever
// may write here while it has no rules, since any workflow they push is given what's in it, and only whoever
// may change the rules once it has some, since what a deployment is given decides where it goes.
import { HttpError } from "@githost/lib/http-error";
import * as DeploymentsSql from "../deployments/deployments-sql.ts";
import type * as Deployments from "../deployments/deployments.ts";
import { rank, type Role } from "../repo/actions.ts";
import type * as Repo from "../repo/repo.ts";

const environmentOf = (
  context: Repo.Context,
  name: string,
): Deployments.EnvironmentVal => {
  const env = DeploymentsSql.selectEnvironment(context.sql, name);
  if (env === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "environment not found",
    });
  return env;
};

/** Whether it asks anything of a job: an approval, a wait, or a ref among some, even before any is named. */
const hasRules = (rules: Deployments.EnvironmentRules): boolean =>
  rules.reviewers.length > 0 || rules.waitMinutes > 0 || rules.refs !== null;

/**
 * The environment, for a change to what it holds by someone whose role here is `role`: 403 where it has rules
 * and they couldn't change those. Asked in the change's own transaction, so it's of the rules as they are then.
 */
function changeable(
  context: Repo.Context,
  name: string,
  role: Role,
): Deployments.EnvironmentVal {
  const env = environmentOf(context, name);
  if (hasRules(env.rules) && rank(role) < rank("admin"))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      code: "role_required",
      message:
        "this environment has rules, so only an administrator of the repository changes its secrets and variables",
    });
  return env;
}

export { changeable, environmentOf };
