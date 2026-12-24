// A merge past its base's rule (Issues.Bypass), said the same way wherever the merge is read: the
// merge's REST answer, the MCP tool's, and the pull request's timeline.
import type * as Issues from "../issues/issues.ts";

/** The rule's parts about checks: said by the checks themselves. */
const CHECK_RULES: ReadonlySet<string> = new Set([
  "required_status_checks",
  "required_check_source",
]);

/**
 * What was skipped, each as a phrase: each required check that hadn't passed ("failing check
 * `test`"), then the rest of the rule by the merge box's reason ("merge queue required").
 */
function bypassParts(b: Issues.Bypass): string[] {
  return [
    ...b.checks.map(
      (c) =>
        (c.state === "failure"
          ? "failing"
          : c.state === "pending"
            ? "pending"
            : "reported, not run,") +
        " check `" +
        c.context +
        "`",
    ),
    ...b.skipped
      .filter((s) => b.checks.length === 0 || !CHECK_RULES.has(s.rule))
      .map((s) => s.reason),
  ];
}

/** What goes before item `i` of a list of `n` in words: "a, b and c". */
const between = (i: number, n: number): string =>
  i === 0 ? "" : i === n - 1 ? " and " : ", ";

/** The branches or patterns of the rules skipped, by their short names; [] when the merge kept none. */
function bypassRules(b: Issues.Bypass): string[] {
  const each = new Set(b.skipped.flatMap((s) => s.patterns ?? []));
  return [
    ...(each.size > 0 ? each : b.pattern === null ? [] : [b.pattern]),
  ].map((p) => p.replace(/^refs\/heads\//, ""));
}

/**
 * A merge past its base's rule, in words: "bypassing the rule on `main`: failing check `test`,
 * merge queue required".
 */
function bypassWords(b: Issues.Bypass): string {
  const rules = bypassRules(b);
  return (
    // As the page says it (Bypassed.astro).
    (rules.length > 1 ? "bypassing the rules" : "bypassing the rule") +
    (rules.length === 0
      ? ""
      : " on " +
        rules
          .map((p, i) => between(i, rules.length) + "`" + p + "`")
          .join("")) +
    ": " +
    bypassParts(b).join(", ")
  );
}

export { between, bypassParts, bypassRules, bypassWords };
