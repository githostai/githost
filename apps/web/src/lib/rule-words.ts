// A branch rule in words, for the rules page (pages/[owner]/[repo]/rules). Imports only types, so
// node --test runs it as it is (test/rule-words.test.ts).
import type * as Protection from "@githost/repo/protection";

/** A rule as its page says it to anyone who reads the repository: what a change has to pass, a line each. */
export function ruleWords(rule: Protection.Rule): string[] {
  const out: string[] = [];
  const r = rule.reviews;
  if (rule.lock) out.push("The branch is locked: nothing can be pushed to it.");
  if (r !== null) {
    out.push(
      r.count === 0
        ? "Changes go through a pull request."
        : `Changes go through a pull request with ${r.count === 1 ? "1 approval" : `${String(r.count)} approvals`}.`,
    );
    if (r.count > 0 && r.dismissStale)
      out.push("A new push takes back the approvals given before it.");
    if (r.lastPush)
      out.push("Someone other than whoever pushed last has to approve.");
    if (r.codeOwners)
      out.push("The owners of the files changed have to approve.");
  }
  if (rule.conversationResolution)
    out.push("Every review conversation has to be resolved.");
  if (rule.checks !== null && rule.checks.contexts.length > 0) {
    out.push(
      rule.checks.strict
        ? "These checks have to pass, with the branch up to date:"
        : "These checks have to pass:",
    );
  }
  if (rule.linearHistory) out.push("History stays linear: no merge commits.");
  if (rule.mergeQueue !== null)
    out.push("Merges go through the merge queue, in order.");
  if (!rule.forcePushes) out.push("Force pushes are refused.");
  if (!rule.deletions) out.push("Deleting the branch is refused.");
  if (rule.blockCreations) out.push("Creating a branch it covers is refused.");
  return out;
}

/** What a change needs to get in under a rule, in a line, for the list of them; the rest is on the rule's own page. */
export function ruleInShort(rule: Protection.Rule): string {
  if (rule.lock) return "Locked: nothing can be pushed to it";
  const r = rule.reviews;
  const checks = rule.checks?.contexts.length ?? 0;
  const needs = [
    ...(r !== null && r.count > 0
      ? [r.count === 1 ? "1 approval" : `${String(r.count)} approvals`]
      : []),
    ...(checks > 0
      ? [checks === 1 ? "1 check" : `${String(checks)} checks`]
      : []),
  ];
  const how =
    (r === null ? "A push or a pull request" : "A pull request") +
    (needs.length > 0 ? ` with ${needs.join(" and ")}` : "") +
    (rule.mergeQueue !== null ? ", through the merge queue" : "");
  return rule.blockCreations ? `${how}. New branches are refused` : how;
}

/** The line of ruleWords that the rule's check names follow. */
export const beforeChecks = (line: string): boolean =>
  line.startsWith("These checks have to pass");

/**
 * A branch rule's refusal, as git and REST word it ("protected: what (what to do)"), in sentences for a
 * page; undefined for any other refusal.
 */
export function refusedByRule(message: string): string | undefined {
  const rule = /^protected: (.+?)(?: \((.+)\))?$/.exec(message);
  if (rule === null) return undefined;
  const what = rule[1] ?? "";
  const todo = rule[2];
  return `A branch rule stops it: ${what}.${todo === undefined ? "" : ` ${todo.charAt(0).toUpperCase()}${todo.slice(1)}.`}`;
}

const NOT_ALLOWED = "You aren't allowed to do that here.";

/** A 403 said to whoever met it: the refusal, then its reason as a sentence of its own. */
export function notAllowed(reason: string): string {
  const said = reason.charAt(0).toUpperCase() + reason.slice(1);
  return `${NOT_ALLOWED} ${said}${/[.!?]$/.test(said) ? "" : "."}`;
}

/** Whether words are `notAllowed`'s, a refusal sending again won't change: a redirect carries only them. */
export const saysNotAllowed = (why: string): boolean =>
  why.startsWith(NOT_ALLOWED);
