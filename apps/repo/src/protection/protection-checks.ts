// A branch rule's required checks, for a write that isn't a push: a commit made through the API or the
// website, a branch brought up to date, a fork synced, a kept tip put back. They hold it as they hold a
// push (git-receive.ts).
import { HttpError } from "@githost/lib/http-error";
import { countItems } from "@githost/lib/row-meter-part";
import * as CiSql from "../ci/ci-sql.ts";
import { unmetChecks } from "../git/git-push-checks.ts";
import { covering } from "../repo/patterns.ts";
import { isEnded } from "../refs/refs.ts";
import type * as Repo from "../repo/repo.ts";
import { strictest } from "./protection-held.ts";
import type * as Protection from "./protection.ts";
import * as ProtectionSql from "./protection-sql.ts";

/** Checks that hadn't passed, in a push's words: every rule's, and those of a rule that holds the writer. */
interface Unmet {
  readonly unmet: readonly string[];
  readonly holding: readonly string[];
}

/**
 * Of `rules`, those whose required checks hold `ref`: all that cover it, but none for an agent's saved work, where
 * nothing runs, so no check could ever pass and the work would be lost (refs.ts isEnded).
 */
const checking = <R extends Protection.Val>(
  ref: string,
  rules: readonly R[],
): readonly R[] => (isEnded(ref) ? [] : covering(ref, rules));

/**
 * Each check `covers`, the rules on a branch, require that hasn't passed at `oid`, and which of them hold a
 * writer who may go past the rules for `past` (can's). `oid` null: a commit that isn't made yet, on which
 * nothing can have passed, so nothing is read for it. A write that `makes` the branch is held only by the rules
 * whose checks hold a new one. Each check read is a batch item: its route's `each`.
 */
function unmetUnder(
  sql: Repo.Context["sql"],
  covers: readonly Protection.Val[],
  oid: Repo.Oid | null,
  past: readonly string[],
  makes: boolean,
): Unmet {
  const over = makes ? covers.filter((v) => v.rule.checksOnCreate) : covers;
  const under = (rules: readonly Protection.Val[]): string[] => {
    const checks = strictest(rules.map((v) => v.rule))?.checks ?? null;
    if (checks === null || checks.contexts.length === 0) return [];
    if (oid === null) return unmetChecks(checks.contexts, []);
    countItems(checks.contexts.length);
    return unmetChecks(
      checks.contexts,
      CiSql.checkStates(sql, oid, checks.contexts, checks.runner),
    );
  };
  const unmet = under(over);
  // Nothing unmet under them all leaves nothing unmet under some.
  if (unmet.length === 0 || past.length === 0) return { unmet, holding: unmet };
  return {
    unmet,
    holding: under(over.filter((v) => !past.includes(v.pattern))),
  };
}

/** unmetUnder(), for the rules on `ref` as they stand. */
const unmetAt = (
  sql: Repo.Context["sql"],
  ref: string,
  oid: Repo.Oid | null,
  past: readonly string[],
  makes: boolean,
): Unmet =>
  unmetUnder(sql, checking(ref, ProtectionSql.applied(sql)), oid, past, makes);

/**
 * What a write that moves the ref `ref` to `oid` (null: a commit it's about to make), or `makes` it there, goes past, by
 * GitHub's rule name, when its writer may (can's `past`); a 403 when they may not.
 */
function requirePassed(
  sql: Repo.Context["sql"],
  ref: string,
  oid: Repo.Oid | null,
  past: readonly string[],
  makes = false,
): string[] {
  const { unmet, holding } = unmetAt(sql, ref, oid, past, makes);
  if (unmet.length === 0) return [];
  if (holding.length === 0) return ["required_status_checks"];
  throw new HttpError({
    status: 403,
    type: "forbidden",
    message: `protected: ${holding.join("; ")} (${makes ? "start it from a commit that has passed" : "make the change on another branch and open a pull request"})`,
    code: "branch_protected",
  });
}

export { checking, unmetUnder, unmetAt, requirePassed };
