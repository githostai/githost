// A branch rule as an org's audit log says it (lib/account/audit.ts): GitHub's branch protection
// in words, never its JSON; and an environment's rules, which the log says the same way. It imports
// nothing of the Workers', so a unit test reads it as it is.
import { waitFor } from "../environment-words.ts";

/** A branch name as people write it: `refs/heads/main` is main. */
export const branch = (r: string): string => r.replace(/^refs\/heads\//, "");

const obj = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
const names = (xs: readonly string[]): string =>
  xs.length <= 1
    ? (xs[0] ?? "")
    : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]!}`;

/** Whether a branch rule, as an entry keeps it, is switched off. */
export const isRuleOff = (v: unknown): boolean => obj(obj(v)?.["off"]) !== null;

/** An environment's rules (githost#579): the reviewers are counted, since the entry has their ids. */
function environmentWords(r: Record<string, unknown>): string {
  const refs = obj(r["refs"]);
  const policies =
    refs !== null && Array.isArray(refs["policies"])
      ? refs["policies"].flatMap((p: unknown) => {
          const name = obj(p)?.["name"];
          return typeof name === "string" ? [name] : [];
        })
      : null;
  const n = Array.isArray(r["reviewers"]) ? r["reviewers"].length : 0;
  const wait = r["waitMinutes"];
  const asks = [
    ...(n === 0
      ? []
      : [
          `approval by ${n === 1 ? "its reviewer" : `one of ${String(n)} reviewers`}`,
        ]),
    ...(r["preventSelfReview"] === true
      ? ["someone other than whoever started the run"]
      : []),
    ...(typeof wait === "number" && wait > 0
      ? [`a wait of ${waitFor(wait)}`]
      : []),
    ...(r["refs"] === "protected"
      ? ["a protected branch"]
      : policies === null
        ? []
        : [
            policies.length === 0
              ? "a branch or tag, none named yet"
              : `${names(policies)} only`,
          ]),
  ];
  return asks.length === 0
    ? "Asks nothing before a deployment."
    : `Asks for ${names(asks)}.`;
}

/**
 * A branch rule in words, as GitHub's branch protection page names its parts: what it asks before a
 * merge, then what it allows or forbids. A part left at its default says nothing.
 */
export function ruleWords(v: unknown): string {
  const r = obj(v);
  if (r === null) return "none";
  if (typeof r["waitMinutes"] === "number") return environmentWords(r);
  const asks: string[] = [];
  const reviews = obj(r["reviews"]);
  if (reviews !== null) {
    const n = typeof reviews["count"] === "number" ? reviews["count"] : 1;
    asks.push(`${String(n)} approving review${n === 1 ? "" : "s"}`);
    if (reviews["codeOwners"] === true) asks.push("code owners' review");
    if (reviews["dismissStale"] === true)
      asks.push("approvals dismissed by a new push");
    if (reviews["lastPush"] === true)
      asks.push("approval of the last push by someone else");
  }
  const checks = obj(r["checks"]);
  const contexts = checks === null ? [] : strings(checks["contexts"]);
  if (contexts.length > 0)
    asks.push(
      `${contexts.length === 1 ? "the check" : "the checks"} ${names(contexts)} passing`,
    );
  if (checks?.["strict"] === true) asks.push("the branch up to date");
  if (r["checksOnCreate"] === true)
    asks.push("the same of a new branch's commit");
  if (r["conversationResolution"] === true) asks.push("conversations resolved");
  if (r["linearHistory"] === true) asks.push("a linear history");
  if (obj(r["mergeQueue"]) !== null) asks.push("merging through a queue");
  const also: string[] = [];
  if (r["lock"] === true) also.push("the branch is read-only");
  if (r["forcePushes"] === true) also.push("force pushes are allowed");
  if (r["deletions"] === true) also.push("it can be deleted");
  if (r["blockCreations"] === true)
    also.push("creating a matching branch is refused");
  // Accounts are named by id.
  const skip =
    (Array.isArray(r["bypass"]) ? r["bypass"].length : 0) +
    (Array.isArray(r["bypassTeams"]) ? r["bypassTeams"].length : 0);
  if (r["enforceAdmins"] === true)
    also.push(
      skip > 0
        ? `${String(skip)} may skip its approvals`
        : "nobody may skip it, administrators included",
    );
  else
    also.push(
      skip > 0
        ? `administrators aren't held to it, and ${String(skip)} may skip its approvals`
        : "administrators aren't held to it",
    );
  const ask =
    asks.length === 0
      ? "Asks nothing before a merge"
      : `Asks for ${names(asks)}`;
  const words = also.length === 0 ? `${ask}.` : `${ask}; ${names(also)}.`;
  return !isRuleOff(r) ? words : `Off. ${words}`;
}
