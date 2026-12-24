// A branch rule's required checks, for a write that isn't a push: a commit made through the API or the
// website, a branch brought up to date, a fork synced, a kept tip put back. They hold it as they hold a
// push (git-receive.ts).
import { HttpError } from "@githost/lib/http-error";
import { countItems } from "@githost/lib/row-meter-part";
import * as CiSql from "../ci/ci-sql.ts";
import { unmetChecks } from "../git/git-push-checks.ts";
import { mostSpecific } from "../repo/patterns.ts";
import type * as Repo from "../repo/repo.ts";
import * as ProtectionSql from "./protection-sql.ts";

/**
 * Each check the rule on `ref` requires that hasn't passed at `oid`, in a push's words; [] when it asks for none.
 * `oid` null: a commit that isn't made yet, on which nothing can have passed, so nothing is read for it. Each
 * check read is a batch item: its route's `each`.
 */
function unmetAt(
  sql: Repo.Context["sql"],
  ref: string,
  oid: Repo.Oid | null,
): string[] {
  const checks = mostSpecific(ref, ProtectionSql.applied(sql))?.rule.checks;
  if (checks == null || checks.contexts.length === 0) return [];
  if (oid === null) return unmetChecks(checks.contexts, []);
  countItems(checks.contexts.length);
  return unmetChecks(
    checks.contexts,
    CiSql.checkStates(sql, oid, checks.contexts, checks.runner),
  );
}

/**
 * What a write that moves the branch `ref` to `oid` (null: a commit it's about to make) goes past, by
 * GitHub's rule name, when its writer may (can's `bypasser`); a 403 when they may not.
 */
function requirePassed(
  sql: Repo.Context["sql"],
  ref: string,
  oid: Repo.Oid | null,
  bypasser: boolean,
): string[] {
  const unmet = unmetAt(sql, ref, oid);
  if (unmet.length === 0) return [];
  if (bypasser) return ["required_status_checks"];
  throw new HttpError({
    status: 403,
    type: "forbidden",
    message: `protected: ${unmet.join("; ")} (make the change on another branch and open a pull request)`,
    code: "branch_protected",
  });
}

export { unmetAt, requirePassed };
