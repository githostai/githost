// Branches and the rules on them, as GitHub's REST answers them: the branch list and one branch
// (each with whether a protection rule covers it), the rules that apply to a branch, and the
// repository's rulesets. Each classic protection rule here is one GitHub ruleset, active or disabled,
// on its pattern: its id is the repository's id and the rule's number there (rulesetId), so it names
// one ruleset on all of githost and survives edits, a change of pattern included.
//
// Every read: the directory's repoByName (1) and one Repo call (1). The Repo decides who reads
// (contents:read) and, for one ruleset, whether its bypass_actors show (rules:admin).
//
// Writes (docs/api/repositories.md "Rulesets"): a ruleset is written as the rule of its one
// pattern, the same rule the branch rule page and classic protection edit, so the Repo decides who
// may (rules:admin) and writes its audit entry. Creating one on a pattern that's protected
// already adds its rules to that pattern's: rulesets on one pattern are one ruleset here.

import { repoByName, type DirectoryRepo } from "@githost/directory/read";
import { pairId, pairOf } from "@githost/github-shapes/ids";
import { covering } from "@githost/repo/patterns";
import type * as Protection from "@githost/repo/protection";
import {
  deleteRule,
  putRule,
  readRules,
} from "@githost/repo/protection-client";
import type * as Refs from "@githost/repo/refs";
import { getBranch as branchOf, listBranches } from "@githost/repo/refs-client";
import { flag, invalid, oneOf, record, text, type Body } from "./body.ts";
import type { Deps } from "./deps.ts";
import { notFound } from "./names.ts";
import { checksOf, queueOf } from "./protection.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  listBranches: 2,
  getBranch: 2,
  branchRules: 2,
  listRulesets: 2,
  getRuleset: 2,
  /** The rules (1), the repository for ~DEFAULT_BRANCH (1), the write (1). */
  createRuleset: 4,
  /** The rules (1), the repository for ~DEFAULT_BRANCH (1), the old pattern's removal (1), the write (1). */
  updateRuleset: 5,
  deleteRuleset: 3,
};

/** GitHub Actions' app id: a required check from githost's runner. */
const RUNNER_APP_ID = 15368;
/** GitHub's RepositoryRole id for the admin role, a ruleset's bypass actor. */
const ADMIN_ROLE = 5;

const HEADS = "refs/heads/";

const enc = encodeURIComponent;

const apiBase = (deps: Deps, d: DirectoryRepo): string =>
  deps.origin + "/api/v3/repos/" + enc(d.owner) + "/" + enc(d.name);

async function repoOf(
  deps: Deps,
  owner: string,
  name: string,
): Promise<DirectoryRepo> {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  return d;
}

/** GitHub's short branch: name, commit, protected. */
function branchShape(deps: Deps, d: DirectoryRepo, b: Refs.Branch) {
  return {
    name: b.name,
    commit: { sha: b.oid, url: apiBase(deps, d) + "/commits/" + b.oid },
    protected: b.protected,
  };
}

/** A branch list's request: GitHub's `page` (1-based), `per_page` (30, at most 100), `protected`. */
export interface BranchesQuery {
  readonly page: number;
  readonly perPage: number;
  readonly protected: boolean | null;
}

/** `GET /repos/:owner/:repo/branches`: by name, a page of them, and whether another follows. */
export async function listBranchesOf(
  deps: Deps,
  owner: string,
  name: string,
  q: BranchesQuery,
) {
  const d = await repoOf(deps, owner, name);
  const page = await listBranches(deps.collab, d.id, q);
  return {
    items: page.items.map((b) => branchShape(deps, d, b)),
    more: page.more,
  };
}

/** `GET /repos/:owner/:repo/branches/:branch` (the branch may hold slashes): 404 Branch not found. */
export async function getBranch(
  deps: Deps,
  owner: string,
  name: string,
  branch: string,
) {
  const d = await repoOf(deps, owner, name);
  const b = await branchOf(deps.collab, d.id, branch);
  const self = apiBase(deps, d) + "/branches/" + enc(b.name);
  return {
    ...branchShape(deps, d, b),
    _links: {
      self,
      html:
        deps.origin +
        "/" +
        d.owner +
        "/" +
        d.name +
        "/tree/" +
        b.name.split("/").map(enc).join("/"),
    },
    protection_url: self + "/protection",
  };
}

/**
 * A rule's ruleset id: its repository's id and its number there (github-shapes' pairId), so it names
 * one ruleset on the whole of githost, as GitHub's ids do, and keeps it when its pattern changes.
 */
export function rulesetId(
  repoId: number,
  v: Pick<Protection.Val, "number">,
): number {
  return pairId(repoId, v.number);
}

/** The rule of `rules` an id names; undefined for one of another repository, or of none. */
function ruleById(
  repoId: number,
  rules: readonly Protection.Val[],
  id: number,
): Protection.Val | undefined {
  const named = pairOf(id);
  if (named === undefined || named.scope !== repoId) return undefined;
  return rules.find((r) => r.number === named.number);
}

/** The merge queue's parameters as GitHub's `merge_queue` rule names them. */
function queueParams(q: Protection.QueueConfig) {
  return {
    check_response_timeout_minutes: q.timeout,
    grouping_strategy: q.grouping,
    max_entries_to_build: q.maxBuild,
    max_entries_to_merge: q.maxMerge,
    merge_method: q.method,
    min_entries_to_merge: q.minMerge,
    min_entries_to_merge_wait_minutes: q.minWait,
  };
}

/**
 * A rule as GitHub's ruleset rule objects (`{type, parameters?}`). `actors` names who may skip its pull
 * request, for those who may change the rule.
 */
function ruleObjects(
  r: Protection.Rule,
  actors: boolean,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  if (r.lock) out.push({ type: "update" });
  if (r.blockCreations) out.push({ type: "creation" });
  if (!r.deletions) out.push({ type: "deletion" });
  if (!r.forcePushes) out.push({ type: "non_fast_forward" });
  if (r.linearHistory) out.push({ type: "required_linear_history" });
  if (r.reviews !== null)
    out.push({
      type: "pull_request",
      parameters: {
        required_approving_review_count: r.reviews.count,
        dismiss_stale_reviews_on_push: r.reviews.dismissStale,
        require_code_owner_review: r.reviews.codeOwners,
        require_last_push_approval: r.reviews.lastPush,
        required_review_thread_resolution: r.conversationResolution,
        ...(actors
          ? {
              bypass_actors: r.bypass,
              bypass_teams: r.bypassTeams.map((t) => t.slug),
            }
          : {}),
      },
    });
  else if (r.conversationResolution)
    out.push({ type: "required_conversation_resolution" });
  if (r.checks !== null) {
    const runner = new Set(r.checks.runner);
    out.push({
      type: "required_status_checks",
      parameters: {
        strict_required_status_checks_policy: r.checks.strict,
        do_not_enforce_on_create: !r.checksOnCreate,
        required_status_checks: r.checks.contexts.map((context) =>
          runner.has(context)
            ? { context, integration_id: RUNNER_APP_ID }
            : { context },
        ),
      },
    });
  }
  if (r.mergeQueue !== null)
    out.push({ type: "merge_queue", parameters: queueParams(r.mergeQueue) });
  return out;
}

/** How many rules a ruleset holds (GraphQL's `rules.totalCount`). */
export const ruleCount = (v: Protection.Val): number =>
  ruleObjects(v.rule, false).length;

/** Whether the rule applies, as GitHub's `enforcement`. */
export const enforcementOf = (v: Protection.Val): "active" | "disabled" =>
  v.rule.off === null ? "active" : "disabled";

/** A pattern by its short name: a branch's without refs/heads/. */
const patternName = (p: string): string =>
  p.startsWith(HEADS) ? p.slice(HEADS.length) : p;

/** What a ruleset is called: as it was written, else its pattern. */
export const rulesetName = (v: Protection.Val): string =>
  v.rule.name ?? patternName(v.pattern);

const iso = (ms: number | null): string | null =>
  ms === null ? null : new Date(ms).toISOString();

/**
 * A rule as GitHub's repository ruleset. `whole` adds what a list leaves out (conditions and
 * rules); `actors` adds bypass_actors, for those who may change the rule: admins, where the rule
 * doesn't hold them, since a ruleset's actor goes past all of it. The people and teams a rule names
 * skip its pull request alone, so they're in the pull_request rule's parameters.
 */
function rulesetShape(
  deps: Deps,
  d: DirectoryRepo,
  v: Protection.Val,
  o: { readonly whole: boolean; readonly actors: boolean },
) {
  const id = rulesetId(d.id, v);
  return {
    id,
    name: rulesetName(v),
    target: v.pattern.startsWith("refs/tags/") ? "tag" : "branch",
    source_type: "Repository",
    source: d.owner + "/" + d.name,
    enforcement: enforcementOf(v),
    ...(o.actors
      ? {
          bypass_actors: [
            ...(v.rule.enforceAdmins
              ? []
              : [
                  {
                    actor_id: ADMIN_ROLE,
                    actor_type: "RepositoryRole",
                    bypass_mode: "always",
                  },
                ]),
          ],
        }
      : {}),
    _links: {
      self: { href: apiBase(deps, d) + "/rulesets/" + String(id) },
      html: {
        href:
          deps.origin +
          "/" +
          enc(d.owner) +
          "/" +
          enc(d.name) +
          "/rules/" +
          String(id),
      },
    },
    ...(o.whole
      ? {
          conditions: {
            ref_name: { include: [v.pattern], exclude: v.rule.exclude },
          },
          rules: ruleObjects(v.rule, o.actors),
        }
      : {}),
    created_at: iso(v.createdAt),
    updated_at: iso(v.updatedAt),
  };
}

/**
 * `GET /repos/:owner/:repo/rules/branches/:branch`: the rules on a branch, [] when none covers it. Each ruleset
 * that covers it holds it, so a type may be there twice, each with its ruleset's id.
 */
export async function branchRules(
  deps: Deps,
  owner: string,
  name: string,
  branch: string,
): Promise<Record<string, unknown>[]> {
  const d = await repoOf(deps, owner, name);
  const { rules } = await readRules(deps.collab, d.id, false);
  const ref = branch.startsWith("refs/") ? branch : HEADS + branch;
  const active = rules.filter((r) => enforcementOf(r) === "active");
  return covering(ref, active).flatMap((v) =>
    ruleObjects(v.rule, false).map((o) => ({
      ...o,
      ruleset_source_type: "Repository",
      ruleset_source: d.owner + "/" + d.name,
      ruleset_id: rulesetId(d.id, v),
      pattern: patternName(v.pattern),
    })),
  );
}

/** `GET /repos/:owner/:repo/rulesets`: one per protected pattern, in the order they were protected. */
export async function listRulesets(deps: Deps, owner: string, name: string) {
  const d = await repoOf(deps, owner, name);
  const { rules } = await readRules(deps.collab, d.id, false);
  return rules.map((v) =>
    rulesetShape(deps, d, v, { whole: false, actors: false }),
  );
}

/** `GET /repos/:owner/:repo/rulesets/:id`: 404 for an id no pattern has. */
export async function getRuleset(
  deps: Deps,
  owner: string,
  name: string,
  id: number,
) {
  const d = await repoOf(deps, owner, name);
  const { rules, actors } = await readRules(deps.collab, d.id, true);
  const v = ruleById(d.id, rules, id);
  if (v === undefined) throw notFound();
  return rulesetShape(deps, d, v, { whole: true, actors });
}

// ---- writes ----

/** The rule types a ruleset may hold here, each with its parameters; any other is refused, by name. */
const RULE_TYPES: ReadonlyMap<string, readonly string[]> = new Map([
  ["creation", []],
  ["update", []],
  ["deletion", []],
  ["non_fast_forward", []],
  ["required_linear_history", []],
  // Ours: a rule may ask for this and take direct pushes too, which GitHub's pull_request rule can't say.
  ["required_conversation_resolution", []],
  [
    "pull_request",
    [
      "required_approving_review_count",
      "dismiss_stale_reviews_on_push",
      "require_code_owner_review",
      "require_last_push_approval",
      "required_review_thread_resolution",
      "bypass_actors",
      "bypass_teams",
      "allowed_merge_methods",
    ],
  ],
  [
    "required_status_checks",
    [
      "strict_required_status_checks_policy",
      "required_status_checks",
      "do_not_enforce_on_create",
    ],
  ],
  [
    "merge_queue",
    [
      "check_response_timeout_minutes",
      "grouping_strategy",
      "max_entries_to_build",
      "max_entries_to_merge",
      "merge_method",
      "min_entries_to_merge",
      "min_entries_to_merge_wait_minutes",
    ],
  ],
]);

/** Whether a parameter asks for nothing: absent, off, or an empty list. */
const asksNothing = (v: unknown): boolean =>
  v === undefined ||
  v === null ||
  v === false ||
  (Array.isArray(v) && v.length === 0);

/** A rule's parameters, each one it could be held to: any other that asks for something is refused, by name. */
function parametersOf(type: string, r: Body): Body {
  const p = record(r, "parameters") ?? {};
  const known = RULE_TYPES.get(type) ?? [];
  const other = Object.keys(p).find(
    (k) => !known.includes(k) && !asksNothing(p[k]),
  );
  if (other !== undefined)
    throw invalid(type + "." + other + " isn't supported here");
  return p;
}

const objects = (b: Body, key: string): Body[] | undefined => {
  const v = b[key];
  if (v === undefined || v === null) return undefined;
  if (
    !Array.isArray(v) ||
    v.some((x) => typeof x !== "object" || x === null || Array.isArray(x))
  )
    throw invalid(key + " must be a list of objects");
  return v.map((x: object) => ({ ...x }));
};

/** Which refs a ruleset covers, as Repo stores them. */
interface Conditions {
  readonly pattern: string;
  readonly exclude: readonly string[];
}

/**
 * `conditions.ref_name`: its one pattern, and those left out of it. More than one pattern isn't kept here, so it's
 * refused rather than answered with less than was asked.
 */
async function conditionsOf(
  b: Body,
  target: "branch" | "tag",
  defaultBranch: () => Promise<string>,
): Promise<Conditions> {
  const ref = record(record(b, "conditions") ?? {}, "ref_name");
  if (ref === undefined)
    throw invalid("conditions.ref_name.include is required");
  const include = ref["include"];
  const exclude = ref["exclude"] ?? [];
  if (!Array.isArray(exclude) || exclude.some((p) => typeof p !== "string"))
    throw invalid("conditions.ref_name.exclude must be a list of patterns");
  if (
    !Array.isArray(include) ||
    include.length !== 1 ||
    typeof include[0] !== "string" ||
    include[0] === ""
  )
    throw invalid(
      "conditions.ref_name.include takes one pattern here: create a ruleset for each",
    );
  let named: Promise<string> | undefined;
  const whole = (p: string): Promise<string> =>
    patternOf(p, target, () => (named ??= defaultBranch()));
  return {
    pattern: await whole(include[0]),
    exclude: await Promise.all(exclude.map((p) => whole(String(p)))),
  };
}

/**
 * One pattern of a condition, as Repo stores it. `~DEFAULT_BRANCH` is the default branch now (`defaultBranch`,
 * asked only then); `~ALL` every branch or tag.
 */
async function patternOf(
  p: string,
  target: "branch" | "tag",
  defaultBranch: () => Promise<string>,
): Promise<string> {
  const prefix = target === "tag" ? "refs/tags/" : "refs/heads/";
  if (p === "~DEFAULT_BRANCH") {
    if (target === "tag") throw invalid("~DEFAULT_BRANCH is a branch");
    return prefix + (await defaultBranch());
  }
  if (p === "~ALL") return prefix + "**";
  if (p.startsWith("refs/")) {
    if (!p.startsWith(prefix))
      throw invalid(
        "conditions.ref_name: a " + target + " ruleset covers " + prefix + "*",
      );
    return p;
  }
  return prefix + p;
}

/**
 * Who goes past the ruleset, always: the repository's admins, or nobody. Any other actor or mode would be
 * held to something else than it says, so each is refused: an organization's admins alone, another role,
 * or a bypass on pull requests only.
 */
function enforceAdminsOf(b: Body): boolean {
  const actors = objects(b, "bypass_actors") ?? [];
  for (const a of actors) {
    if (a["actor_type"] !== "RepositoryRole" || a["actor_id"] !== ADMIN_ROLE)
      throw invalid(
        'bypass_actors: only the repository\'s admins go past a whole ruleset here ({"actor_type": "RepositoryRole", "actor_id": 5}, an organization\'s owners among them); name people and teams who skip its pull request in the pull_request rule\'s bypass_actors and bypass_teams',
      );
    if ((a["bypass_mode"] ?? "always") !== "always")
      throw invalid(
        "bypass_actors: bypass_mode is always here: who goes past a ruleset does so on pushes and pull requests alike, and the audit log says so",
      );
  }
  return actors.length === 0;
}

/** A pull_request rule's parameters as Repo's reviews, and who may skip them. */
function reviewsFrom(
  p: Body,
): Pick<
  Protection.RuleWrite,
  "reviews" | "conversationResolution" | "bypass" | "bypassTeams"
> {
  const n = p["required_approving_review_count"] ?? 0;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 6)
    throw invalid(
      "pull_request.required_approving_review_count must be 0 to 6",
    );
  const methods = p["allowed_merge_methods"];
  if (
    !asksNothing(methods) &&
    !(
      Array.isArray(methods) &&
      ["merge", "squash", "rebase"].every((m) => methods.includes(m))
    )
  )
    throw invalid(
      "pull_request.allowed_merge_methods isn't supported: the repository's settings say how pull requests merge, and a required_linear_history rule refuses merge commits",
    );
  const ids = p["bypass_actors"] ?? [];
  if (
    !Array.isArray(ids) ||
    ids.some((x) => typeof x !== "number" || !Number.isSafeInteger(x))
  )
    throw invalid("pull_request.bypass_actors must be a list of account ids");
  const teams = p["bypass_teams"] ?? [];
  if (!Array.isArray(teams) || teams.some((x) => typeof x !== "string"))
    throw invalid("pull_request.bypass_teams must be a list of team slugs");
  return {
    reviews: {
      count: n,
      dismissStale: flag(p, "dismiss_stale_reviews_on_push") ?? false,
      lastPush: flag(p, "require_last_push_approval") ?? false,
      codeOwners: flag(p, "require_code_owner_review") ?? false,
    },
    conversationResolution:
      flag(p, "required_review_thread_resolution") ?? false,
    bypass: ids.map(Number),
    bypassTeams: teams.map(String),
  };
}

/**
 * `rules` onto `base`: each type named sets its part; with `whole`, a type not named is off (a
 * ruleset's rules are the whole of it), otherwise it's left as `base` had it.
 */
function rulesOnto(
  base: Protection.RuleWrite,
  rules: readonly Body[],
  whole: boolean,
): Protection.RuleWrite {
  const named = new Map<string, Body>();
  for (const r of rules) {
    const type = r["type"];
    if (typeof type !== "string" || !RULE_TYPES.has(type))
      throw invalid(
        "rules: " +
          (typeof type === "string" ? type : "a rule without a type") +
          " isn't supported here; the rules are " +
          [...RULE_TYPES.keys()].join(", "),
      );
    named.set(type, parametersOf(type, r));
  }
  const has = (t: string): boolean | undefined =>
    named.has(t) ? true : whole ? false : undefined;
  const pr = named.get("pull_request");
  const checks = named.get("required_status_checks");
  const unheld =
    checks === undefined ? undefined : flag(checks, "do_not_enforce_on_create");
  const queue = named.get("merge_queue");
  const reviewsPart =
    pr !== undefined
      ? reviewsFrom(pr)
      : whole
        ? {
            reviews: null,
            conversationResolution: false,
            bypass: [],
            bypassTeams: [],
          }
        : {};
  return {
    ...base,
    blockCreations: has("creation") ?? base.blockCreations,
    lock: has("update") ?? base.lock,
    deletions:
      has("deletion") === undefined ? base.deletions : has("deletion") !== true,
    forcePushes:
      has("non_fast_forward") === undefined
        ? base.forcePushes
        : has("non_fast_forward") !== true,
    linearHistory: has("required_linear_history") ?? base.linearHistory,
    ...reviewsPart,
    ...(named.has("required_conversation_resolution")
      ? { conversationResolution: true }
      : {}),
    // Not said, a new branch isn't held, unless the rule holds one already.
    ...(unheld === undefined ? {} : { checksOnCreate: !unheld }),
    checks:
      checks !== undefined
        ? checksOf({
            required_status_checks: {
              strict:
                flag(checks, "strict_required_status_checks_policy") ?? false,
              checks: checks["required_status_checks"] ?? [],
            },
          })
        : whole
          ? null
          : base.checks,
    mergeQueue:
      queue !== undefined
        ? queueOf({ merge_queue: queue })
        : whole
          ? null
          : base.mergeQueue,
  };
}

/** Whether two lists name the same patterns, in whatever order. */
const sameNames = (a: readonly string[], b: readonly string[]): boolean =>
  [...new Set(a)].sort().join(" ") === [...new Set(b)].sort().join(" ");

/** What a stored rule writes back as, unchanged. */
function writeOf(r: Protection.Rule): Protection.RuleWrite {
  const { off, bypassTeams, ...rest } = r;
  return {
    ...rest,
    on: off === null,
    bypassTeams: bypassTeams.map((t) => t.slug),
  };
}

/** Nothing protected: what a rule is before any of a ruleset's rules apply. */
const NOTHING: Protection.RuleWrite = {
  reviews: null,
  checks: null,
  enforceAdmins: true,
  linearHistory: false,
  forcePushes: true,
  deletions: true,
  blockCreations: false,
  lock: false,
  conversationResolution: false,
  bypass: [],
  bypassTeams: [],
  mergeQueue: null,
  checksOnCreate: false,
};

/** `enforcement`: whether the ruleset applies; undefined when it isn't given. */
function onOf(b: Body): boolean | undefined {
  const enforcement = text(b, "enforcement");
  if (enforcement === undefined) return undefined;
  if (enforcement !== "active" && enforcement !== "disabled")
    throw invalid(
      "enforcement: active or disabled; evaluate isn't supported here",
    );
  return enforcement === "active";
}

/** What a ruleset is to be called; undefined when it isn't given. */
const nameOf = (b: Body): string | undefined => text(b, "name");

/** `target` as kept here: branch or tag rules. */
function targetOf(b: Body, now?: "branch" | "tag"): "branch" | "tag" {
  const t = oneOf(b, "target", ["branch", "tag", "push"] as const);
  if (t === "push") throw invalid("target: push rulesets aren't supported");
  return t ?? now ?? "branch";
}

/** The directory row, and the default branch when a pattern asks for it (one Repo call then). */
function defaultOf(deps: Deps, d: DirectoryRepo): () => Promise<string> {
  return async () => {
    const view = await deps.repo.get({ repoId: d.id });
    if (view.empty)
      throw invalid("~DEFAULT_BRANCH: the repository has no branch yet");
    return view.repo.defaultBranch;
  };
}

/**
 * `POST /repos/:owner/:repo/rulesets {name, target?, enforcement, bypass_actors?, conditions,
 * rules}`: its pattern's rule. A pattern protected already keeps its rule, with this ruleset's
 * rules added; but one can't be added switched off to a rule that's on, nor on to one that's off, since
 * they'd be one rule. 201 with the ruleset whole.
 */
export async function createRuleset(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
) {
  const d = await repoOf(deps, owner, name);
  const target = targetOf(b);
  const on = onOf(b) ?? true;
  const { pattern, exclude } = await conditionsOf(
    b,
    target,
    defaultOf(deps, d),
  );
  const rules = objects(b, "rules") ?? [];
  const { rules: stored } = await readRules(deps.collab, d.id, false);
  const was = stored.find((r) => r.pattern === pattern);
  if (was !== undefined && on !== (enforcementOf(was) === "active"))
    throw invalid(
      `enforcement: ${pattern} has a ruleset already, ${on ? "switched off" : "in force"} (${String(rulesetId(d.id, was))}): change that one`,
    );
  if (was !== undefined && !sameNames(exclude, was.rule.exclude))
    throw invalid(
      `conditions.ref_name.exclude: ${pattern} has a ruleset already, which leaves out ${was.rule.exclude.length === 0 ? "nothing" : was.rule.exclude.join(", ")} (${String(rulesetId(d.id, was))}): change that one`,
    );
  const base = was === undefined ? NOTHING : writeOf(was.rule);
  const write = rulesOnto(
    {
      ...base,
      // One added to a rule that's there is part of that one, which keeps its name.
      ...(was === undefined ? { name: nameOf(b) } : {}),
      exclude,
      on,
      enforceAdmins:
        b["bypass_actors"] === undefined && was !== undefined
          ? base.enforceAdmins
          : enforceAdminsOf(b),
    },
    rules,
    was === undefined,
  );
  const v = await putRule(deps.collab, d.id, pattern, write);
  return rulesetShape(deps, d, v, { whole: true, actors: true });
}

/**
 * `PUT /repos/:owner/:repo/rulesets/:id`: what's given replaces that part (`rules` all of them);
 * new conditions move the rule to their pattern. 404 for an id no pattern has.
 */
export async function updateRuleset(
  deps: Deps,
  owner: string,
  name: string,
  id: number,
  b: Body,
) {
  const d = await repoOf(deps, owner, name);
  const { rules: stored } = await readRules(deps.collab, d.id, false);
  const was = ruleById(d.id, stored, id);
  if (was === undefined) throw notFound();
  const target = targetOf(
    b,
    was.pattern.startsWith("refs/tags/") ? "tag" : "branch",
  );
  const { pattern, exclude } =
    b["conditions"] === undefined
      ? { pattern: was.pattern, exclude: was.rule.exclude }
      : await conditionsOf(b, target, defaultOf(deps, d));
  const base = writeOf(was.rule);
  const rules = objects(b, "rules");
  const write = rulesOnto(
    {
      ...base,
      name: nameOf(b) ?? base.name,
      exclude,
      on: onOf(b) ?? base.on,
      enforceAdmins:
        b["bypass_actors"] === undefined
          ? base.enforceAdmins
          : enforceAdminsOf(b),
    },
    rules ?? [],
    rules !== undefined,
  );
  if (pattern !== was.pattern && stored.some((r) => r.pattern === pattern))
    throw invalid(
      "conditions: " + pattern + " has a ruleset already: change that one",
    );
  // A new pattern moves the rule in the Repo's one write, keeping its number and so its id.
  const v = await putRule(deps.collab, d.id, pattern, {
    ...write,
    ...(pattern === was.pattern ? {} : { from: was.pattern }),
  });
  return rulesetShape(deps, d, v, { whole: true, actors: true });
}

/** `DELETE /repos/:owner/:repo/rulesets/:id`: its pattern unprotected. 404 for an id no pattern has. */
export async function deleteRuleset(
  deps: Deps,
  owner: string,
  name: string,
  id: number,
): Promise<void> {
  const d = await repoOf(deps, owner, name);
  const { rules } = await readRules(deps.collab, d.id, false);
  const v = ruleById(d.id, rules, id);
  if (v === undefined) throw notFound();
  await deleteRule(deps.collab, d.id, v.pattern);
}
