// What the rules that cover a branch ask together (githost#1047). Each holds the branch by itself, so what
// they ask is the strictest of each part, and whoever one of them lets past is still held by the others. Pure.
import type * as Protection from "./protection.ts";

const any = (
  rules: readonly Protection.Rule[],
  asks: (r: Protection.Rule) => boolean,
): boolean => rules.some(asks);

function strictestReviews(
  rules: readonly Protection.Rule[],
): Protection.Reviews | null {
  const all = rules.flatMap((r) => (r.reviews === null ? [] : [r.reviews]));
  return all.length === 0
    ? null
    : {
        count: Math.max(...all.map((r) => r.count)),
        dismissStale: all.some((r) => r.dismissStale),
        lastPush: all.some((r) => r.lastPush),
        codeOwners: all.some((r) => r.codeOwners),
      };
}

/** Every required check, one that any of the rules wants from githost's runner wanted from there. */
function strictestChecks(
  rules: readonly Protection.Rule[],
): Protection.RequiredChecks | null {
  const all = rules.flatMap((r) => (r.checks === null ? [] : [r.checks]));
  return all.length === 0
    ? null
    : {
        strict: all.some((c) => c.strict),
        contexts: [...new Set(all.flatMap((c) => c.contexts))],
        runner: [...new Set(all.flatMap((c) => c.runner))],
      };
}

/** What a branch asks for under every one of `rules`. */
type Strictest = Pick<
  Protection.Rule,
  | "reviews"
  | "checks"
  | "linearHistory"
  | "lock"
  | "conversationResolution"
  | "mergeQueue"
>;

/** `rules` as one, the strictest of each part; its queue is the first's that has one. Null without a rule. */
function strictest(rules: readonly Protection.Rule[]): Strictest | null {
  return rules.length === 0
    ? null
    : {
        reviews: strictestReviews(rules),
        checks: strictestChecks(rules),
        linearHistory: any(rules, (r) => r.linearHistory),
        lock: any(rules, (r) => r.lock),
        conversationResolution: any(rules, (r) => r.conversationResolution),
        mergeQueue:
          rules.find((r) => r.mergeQueue !== null)?.mergeQueue ?? null,
      };
}

/** Whether a rule doesn't hold administrators, and `admin` is one: nothing in it does. */
const exempts = (
  rule: Pick<Protection.Rule, "enforceAdmins">,
  admin: boolean,
): boolean => admin && !rule.enforceAdmins;

/** Whether any of `rules` refuses a merge commit to an administrator (`admin`), or to anybody else. */
const refusesMerges = (
  rules: readonly Pick<Protection.Rule, "linearHistory" | "enforceAdmins">[],
  admin: boolean,
): boolean => rules.some((r) => r.linearHistory && !exempts(r, admin));

export type { Strictest };
export { strictest, exempts, refusesMerges };
