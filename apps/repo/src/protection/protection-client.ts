// The protection aspect's typed client (backend-client): one function per route in
// protection-routes.ts, each one call to the repository's object `r<repoId>` on the caller's seal
// (or a front's on it). A pattern goes as one segment: `release/*` travels as `release%2F*`.
import type { Older } from "@githost/lib/older";
import { pathSegment as seg } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Protection from "./protection.ts";

const rulePath = (pattern: string): string => "/protection/" + seg(pattern);

/**
 * A rule as a repository answers it. One on the release before answers without when a rule was made, and a
 * rule it saved has none: both read as its last change. Nor does it say what a rule leaves out, what its ruleset
 * is called or whether its checks hold a new branch: nothing, its pattern and no, there.
 */
type OlderVal = Omit<Older<Protection.Val, "createdAt">, "rule"> & {
  readonly rule: Older<Protection.Rule, "exclude" | "name" | "checksOnCreate">;
};

const valOf = (v: OlderVal): Protection.Val => ({
  ...v,
  rule: {
    ...v.rule,
    checksOnCreate: v.rule.checksOnCreate ?? false,
    exclude: v.rule.exclude ?? [],
    name: v.rule.name ?? null,
  },
  createdAt: v.createdAt ?? v.updatedAt,
});

/** `GET /protection`: every protected pattern with its rule, in the order they were protected. */
async function listRules(
  access: CollabAccess,
  repoId: number,
): Promise<Protection.Val[]> {
  const rules = await (
    await callRepo(access, repoId, "GET", "/protection")
  ).json<OlderVal[]>();
  return rules.map(valOf);
}

/** `GET /rules`: every rule as a reader sees them; `actors` asks whether the caller may change them. */
async function readRules(
  access: CollabAccess,
  repoId: number,
  actors: boolean,
): Promise<Protection.Rules> {
  const answer = await (
    await callRepo(access, repoId, "GET", actors ? "/rules?actors=1" : "/rules")
  ).json<
    Omit<Protection.Rules, "rules"> & { readonly rules: readonly OlderVal[] }
  >();
  return { ...answer, rules: answer.rules.map(valOf) };
}

/** `GET /protection/:pattern`: the rule written for exactly `pattern`; 404 when it isn't protected. */
async function getRule(
  access: CollabAccess,
  repoId: number,
  pattern: string,
): Promise<Protection.Val> {
  return valOf(
    await (
      await callRepo(access, repoId, "GET", rulePath(pattern))
    ).json<OlderVal>(),
  );
}

/** `PUT /protection/:pattern`: write its rule, protecting it if it wasn't. */
async function putRule(
  access: CollabAccess,
  repoId: number,
  pattern: string,
  rule: Protection.RuleWrite,
): Promise<Protection.Val> {
  return valOf(
    await (
      await callRepo(access, repoId, "PUT", rulePath(pattern), rule)
    ).json<OlderVal>(),
  );
}

/** `DELETE /protection/:pattern`: unprotect it; 404 when it isn't protected. */
async function deleteRule(
  access: CollabAccess,
  repoId: number,
  pattern: string,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", rulePath(pattern));
}

export { listRules, readRules, getRule, putRule, deleteRule };
