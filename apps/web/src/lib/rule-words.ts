// A branch rule in words, for the rules page (pages/[owner]/[repo]/rules). Imports only types, so
// node --test runs it as it is (test/rule-words.test.ts).
import type * as Protection from "@githost/repo/protection";

/** Whether the rule is switched off: kept, and holding nobody. */
export const isOff = (rule: Protection.Rule): boolean => rule.off !== null;

/** The approvals a rule asks for: asking for one from other than the last pusher asks for one. */
export const approvalsOf = (r: Protection.Reviews): number =>
  Math.max(r.count, r.lastPush ? 1 : 0);

/** What its ruleset is called, which a tool that wrote it goes by; nothing for one that goes by its pattern. */
const named = (rule: Protection.Rule): string[] =>
  rule.name === null ? [] : [`Its ruleset is called “${rule.name}”.`];

/** A rule as its page says it to anyone who reads the repository: what a change has to pass, a line each. */
export function ruleWords(rule: Protection.Rule): string[] {
  const out: string[] = [];
  const r = rule.reviews;
  const without = leavesOut(rule);
  out.push(...named(rule));
  if (without !== undefined) out.push(without);
  if (rule.lock) out.push("The branch is locked.");
  if (r !== null) {
    out.push(
      approvalsOf(r) === 0
        ? "Changes go through a pull request."
        : `Changes go through a pull request with ${approvalsOf(r) === 1 ? "1 approval" : `${String(r.count)} approvals`}.`,
    );
    if (approvalsOf(r) > 0 && r.dismissStale)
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
    if (rule.checksOnCreate)
      out.push("A new branch starts from a commit that has passed them.");
  }
  if (rule.linearHistory) out.push("History stays linear: no merge commits.");
  if (rule.mergeQueue !== null)
    out.push("Merges go through the merge queue, in order.");
  if (!rule.forcePushes) out.push("Force pushes are refused.");
  if (!rule.deletions) out.push("Deleting the branch is refused.");
  if (rule.blockCreations) out.push("Creating a branch it covers is refused.");
  return out;
}

/** What a change needs to get in under a rule, in a line, for the administrators' list of them; the rest is on the rule's own page. */
export function ruleInShort(rule: Protection.Rule): string {
  if (rule.lock)
    return rule.enforceAdmins
      ? "Locked: nothing can be pushed to it"
      : "Locked: only administrators can push to it";
  const r = rule.reviews;
  const checks = rule.checks?.contexts.length ?? 0;
  const needs = [
    ...(r !== null && approvalsOf(r) > 0
      ? [approvalsOf(r) === 1 ? "1 approval" : `${String(r.count)} approvals`]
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

/** "a, b and c". */
const listed = (xs: readonly string[]): string =>
  xs.length < 2
    ? xs.join("")
    : `${xs.slice(0, -1).join(", ")} and ${xs.slice(-1).join("")}`;

/** A pattern as pages write it: a branch's without refs/heads/. */
const short = (p: string): string => p.replace(/^refs\/heads\//, "");

/** Which branches a rule leaves out of its pattern, or undefined for none. */
const leavesOut = (rule: Protection.Rule): string | undefined =>
  rule.exclude.length === 0
    ? undefined
    : `It doesn't cover ${listed(rule.exclude.map(short))}.`;

/** The other rules in force that share branches with a rule, by pattern: every branch of its, or only some. */
export interface Beside {
  readonly whole: readonly string[];
  readonly part: readonly string[];
}

const rulesFor = (patterns: readonly string[]): string =>
  `${patterns.length === 1 ? "The rule" : "The rules"} for ${listed(patterns.map(short))}`;
const cover = (patterns: readonly string[]): string =>
  patterns.length === 1 ? "covers" : "cover";

/** That other rules hold a pattern's branches as well, since each of them counts; undefined for none. */
export function besideWords(pattern: string, b: Beside): string | undefined {
  const all = b.whole.length + b.part.length === 1 ? "both" : "every one";
  const said = [
    ...(b.whole.length === 0
      ? []
      : [
          `${rulesFor(b.whole)} ${cover(b.whole)} ${pattern} too, and a change there has to meet ${all}.`,
        ]),
    ...(b.part.length === 0
      ? []
      : [
          `${rulesFor(b.part)} ${cover(b.part)} some of the same branches, and a change to those has to meet ${all}.`,
        ]),
  ];
  return said.length === 0 ? undefined : said.join(" ");
}

/** What still holds `pattern`'s branches without a rule of its own, else what anyone could then do (`open`, onceDeleted's). */
export function stillHeld(pattern: string, b: Beside, open: string): string {
  if (b.whole.length > 0)
    return `${rulesFor(b.whole)} still ${cover(b.whole)} ${pattern}.`;
  return b.part.length === 0
    ? open
    : `${open} ${rulesFor(b.part)} still ${cover(b.part)} some of those branches.`;
}

/** What ruleInShort leaves out, for the administrators' list: what else the rule asks, what it lets through, and who may skip it. */
export function ruleAlso(rule: Protection.Rule): string[] {
  const asks = [
    ...(rule.reviews?.codeOwners === true ? ["code owners' approval"] : []),
    ...(rule.reviews?.lastPush === true ? ["approval of the last push"] : []),
    ...(rule.conversationResolution ? ["resolved conversations"] : []),
    ...(rule.linearHistory ? ["no merge commits"] : []),
    ...(rule.checksOnCreate ? ["passed checks before a new branch"] : []),
  ];
  const lets = [
    ...(rule.forcePushes ? ["force pushes"] : []),
    ...(rule.deletions ? ["deleting the branch"] : []),
  ];
  const others = rule.bypass.length + rule.bypassTeams.length;
  const admins = !rule.enforceAdmins;
  const without = leavesOut(rule);
  return [
    ...named(rule),
    ...(without === undefined ? [] : [without]),
    ...(asks.length > 0 ? [`Also asks for ${listed(asks)}.`] : []),
    ...(lets.length > 0 ? [`Allows ${listed(lets)}.`] : []),
    ...(admins ? ["It doesn't hold administrators."] : []),
    ...(others > 0
      ? [
          `${String(others)} ${others === 1 ? "person or team" : "people or teams"} can skip its approvals.`,
        ]
      : []),
  ];
}

/**
 * What anyone who can write could do once `rule` is gone and no other rule covers `pattern`, in a sentence:
 * what somebody agrees to by deleting it. `isDefault`: it's the default branch, which nobody can delete.
 */
export function onceDeleted(
  rule: Protection.Rule,
  pattern: string,
  isDefault: boolean,
  /** The rule holds nobody already, being off. */
  already = false,
): string {
  const many = pattern.includes("*");
  const branch = many ? `any branch that ${pattern} covers` : pattern;
  const checks = (rule.checks?.contexts.length ?? 0) > 0;
  const without = [
    ...(rule.reviews !== null
      ? [
          "a pull request",
          ...(approvalsOf(rule.reviews) > 0 ? ["an approval"] : []),
        ]
      : []),
    ...(checks ? ["a passing check"] : []),
  ];
  const can = [
    ...(rule.lock || rule.reviews !== null
      ? [
          `push straight to ${branch}${without.length === 0 ? "" : `, without ${listed(without).replace(" and ", " or ")}`}`,
        ]
      : checks
        ? [`push or merge into ${branch} while its checks fail`]
        : []),
    ...(rule.reviews === null && rule.mergeQueue !== null
      ? ["merge without the merge queue"]
      : []),
    ...(rule.forcePushes
      ? []
      : ["replace the commits there with a force push"]),
    ...(rule.deletions || isDefault
      ? []
      : [many ? "delete such a branch" : `delete ${pattern}`]),
    ...(rule.blockCreations && many ? ["start a new one"] : []),
  ];
  const then = already ? "" : " then";
  return can.length === 0
    ? `Anyone who can write here can${then} change ${branch} freely.`
    : `Anyone who can write here, agents included, can${then} ${can.length === 1 ? can.join("") : `${can.slice(0, -1).join("; ")}; and ${can.slice(-1).join("")}`}.`;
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

/** A change that a mod refused, or that githost did since a mod gave no answer. */
export interface ModRefusal {
  /** The mod's file in .githost/mods, without its .ts; undefined where no one mod refused it. */
  readonly file: string | undefined;
  /** What to say of it: `title` is the mod's own, where it has one. */
  readonly words: (title?: string) => string;
}

/**
 * A mod's refusal, as git and REST word it (apps/repo's refusalLine: "mod <file>/<hook> refused <ref>:", then its words
 * two spaces in), for a page, where nobody asked about a ref; undefined for any other refusal.
 */
export function refusedByMod(message: string): ModRefusal | undefined {
  const m =
    /^(?:mod ([^/\s]+)\/\S+|(.+)) refused refs\/\S+:\n((?: {2}.*(?:\n|$))+)/m.exec(
      message,
    );
  if (m === null) return undefined;
  const file = m[1];
  const by = m[2] ?? "";
  const said = (m[3] ?? "").replace(/^ {2}/gm, "").trim();
  const it = by.endsWith(".ts") ? `The mod ${by}` : by.replace(/^the /, "The ");
  return {
    file,
    words: (title) =>
      `${file === undefined ? it : `The mod ${title === undefined ? file : `“${title}”`}`} refused it: ${said}${/[.!?]$/.test(said) ? "" : "."}`,
  };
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
