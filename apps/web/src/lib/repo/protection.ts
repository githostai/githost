// One branch rule in the settings (pages/[owner]/[repo]/settings/branches/[...pattern].astro), on
// the repository's Repo object with the viewer's seal: its protected patterns and their rules
// (ProtectionClient), written back whole with only the part a form holds changed. The workflow job
// names come from the checks at the default branch's tip (RefsClient, then CiClient) and from its workflow files,
// which name a job that hasn't run yet or runs only on pull requests: a check a job
// makes defaults to "githost runs it", so a new rule is safe without anyone knowing the field exists.
//
// Bounds, in subrequests: ruleView 4 (the rules, the default branch's tip, its checks, its workflows' jobs); skipView 3 (the
// organization's teams, any of the rule's past the first page, everyone's names); a save 1, one more to read
// its teams' names where it names any, and up to 2 more to find whoever is being added; removeRule 1.

import * as CiClient from "@githost/repo/ci-client";
import { HttpError } from "@githost/lib/http-error";
import type * as Protection from "@githost/repo/protection";
import { covers, coversAll, overlaps } from "@githost/repo/patterns";
import * as ProtectionClient from "@githost/repo/protection-client";
import * as RefsClient from "@githost/repo/refs-client";
import * as Tenant from "@githost/repo/tenant";
import { accountIdOf } from "../account/org-settings";
import type { User } from "../collab";
import {
  QUEUE_DEFAULTS,
  type Lands,
  type QueueForm,
  type RequiredRow,
} from "../protection";
import { approvalsOf, isOff, type Beside } from "../rule-words";
import type { Services } from "../services/request";
import { onRepo, people } from "./collab";
import type { FoundRepo } from "./page";

/** Checks read at the default branch's tip for the job names: one page. */
const CHECKS_READ = 100;
/** Teams offered to add to who may skip a rule: one page. */
const TEAMS_OFFERED = 100;

/** Branches looked at to say how many a pattern covers: one page. */
const COUNTED = 100;

/** What a new rule starts as: the rule a protected branch has always had (a pull request, one approval of its head). */
const NEW_REVIEWS: Protection.Reviews = {
  count: 1,
  dismissStale: true,
  lastPush: false,
  codeOwners: false,
};
const NEW_RULE: Protection.Rule = {
  reviews: NEW_REVIEWS,
  checks: null,
  enforceAdmins: true,
  linearHistory: false,
  forcePushes: false,
  deletions: false,
  blockCreations: false,
  lock: false,
  conversationResolution: false,
  bypass: [],
  bypassTeams: [],
  mergeQueue: null,
  checksOnCreate: false,
  exclude: [],
  name: null,
  off: null,
};

/** What the page reads for `pattern` (a branch name or pattern, refs/heads/ left off). */
export interface RuleView {
  /** This pattern's own rule, on or off; null when it has none. */
  readonly found: Protection.Val | null;
  /** The other rules in force on its branches: each holds them as well. */
  readonly beside: Beside;
  /** The checks the default branch's workflow jobs made, or would make on a pull request, by name, sorted. */
  readonly jobs: string[];
  /** The workflow files couldn't be read just now, so a name `jobs` lacks may be a job's all the same. */
  readonly jobsUnread: boolean;
}

type Access = Parameters<typeof ProtectionClient.listRules>[0];

async function access(s: Services, on: string | null): Promise<Access> {
  return { RepoDomain: (await s.env()).RepoDomain, token: on ?? undefined };
}

/** The pattern as Repo normalizes a branch's: `refs/heads/<pattern>`. */
const full = (pattern: string): string => "refs/heads/" + pattern;

/** Which of `others`, rules in force, cover branches `pattern`'s own rule does or would: all of them, or some. */
function besideOf(
  pattern: string,
  own: Protection.Val | null,
  others: readonly Protection.Val[],
): Beside {
  const it = full(pattern);
  const shared = others.filter(
    (o) =>
      overlaps(o.pattern, it) &&
      !coversAll(o.rule.exclude, it) &&
      !coversAll(own?.rule.exclude ?? [], o.pattern),
  );
  const whole = shared.filter(
    (o) =>
      coversAll([o.pattern], it) &&
      !o.rule.exclude.some((e) => overlaps(e, it)),
  );
  return {
    whole: whole.map((o) => o.pattern),
    part: shared.filter((o) => !whole.includes(o)).map((o) => o.pattern),
  };
}

/** The rule for `pattern` and the default branch's job names. */
export async function ruleView(
  s: Services,
  r: FoundRepo,
  pattern: string,
): Promise<RuleView> {
  const branch = r.view.empty ? null : r.view.repo.defaultBranch;
  return s.withSeal(async (on) => {
    const a = await access(s, on);
    s.budget.spend("repo protection rules");
    const [rules, ran, filed] = await Promise.all([
      ProtectionClient.listRules(a, r.repoId),
      branch === null ? Promise.resolve([]) : jobNames(s, a, r.repoId, branch),
      branch === null ? Promise.resolve([]) : filedNames(s, a, r.repoId),
    ]);
    const found = rules.find((x) => x.pattern === full(pattern)) ?? null;
    return {
      found,
      beside: besideOf(
        pattern,
        found,
        rules.filter((x) => x !== found && !isOff(x.rule)),
      ),
      jobs: [...new Set([...ran, ...(filed ?? [])])].sort(),
      jobsUnread: filed === undefined,
    };
  });
}

/** Every rule here, as any reader sees them. 1 subrequest. */
export async function rulesOf(
  s: Services,
  repoId: number,
): Promise<readonly Protection.Val[]> {
  return s.withSeal(async (on) => {
    const a = await access(s, on);
    s.budget.spend("repo protection rules");
    return (await ProtectionClient.readRules(a, repoId, false)).rules;
  });
}

/** The names of the checks workflow jobs made at `branch`'s tip; none when it can't tell. */
async function jobNames(
  s: Services,
  a: Access,
  repoId: number,
  branch: string,
): Promise<string[]> {
  try {
    s.budget.spend("repo branch tip");
    const tip = await RefsClient.branchTip(a, repoId, branch);
    if (tip === undefined) return [];
    s.budget.spend("repo checks");
    const page = await CiClient.listChecks(a, repoId, tip, {
      limit: CHECKS_READ,
    });
    return [
      ...new Set(page.items.filter((c) => c.kind === "job").map((c) => c.name)),
    ].sort();
  } catch (e) {
    // No such branch or checks for the viewer (a 4xx): no job names. Anything else is the error
    // it is, so a check never quietly defaults to "anyone with write can report it".
    if (e instanceof HttpError && e.status < 500) return [];
    throw e;
  }
}

/** The jobs the default branch's workflow files name; undefined when they can't be read now, and none for who may not. */
async function filedNames(
  s: Services,
  a: Access,
  repoId: number,
): Promise<readonly string[] | undefined> {
  try {
    s.budget.spend("repo workflow jobs");
    return await CiClient.workflowJobNames(a, repoId);
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    // The rest of the rule can still be read and changed: only adding a check needs to know.
    return e.status < 500 ? [] : undefined;
  }
}

/** The rule as the page's forms show it: a new rule's settings where none applies. */
export const ruleOf = (found: Protection.Val | null): Protection.Rule =>
  found?.rule ?? NEW_RULE;

/** The rule's approval settings; a new rule's where a push is allowed, which keeps none. */
export const reviewsOf = (rule: Protection.Rule): Protection.Reviews =>
  rule.reviews ?? NEW_REVIEWS;

/**
 * Turns `pattern`'s own rule on, or off for a while: all of it stays as it is. Answers whether it's on now, as
 * the repository says: one still on an older release takes the write, and leaves the rule on.
 */
export const turnRule = async (
  s: Services,
  r: FoundRepo,
  pattern: string,
  own: Protection.Val,
  on: boolean,
): Promise<boolean> =>
  !isOff((await putRule(s, r, pattern, own.rule, [], on)).rule);

/** How many branches `pattern`'s rule covers now, of the first COUNTED; null when there may be more. 1 subrequest. */
export async function branchesCovered(
  s: Services,
  r: FoundRepo,
  own: Protection.Val,
): Promise<number | null> {
  return onRepo(s, "repo branches covered", async (a) => {
    const page = await RefsClient.listBranches(a, r.repoId, {
      page: 1,
      perPage: COUNTED,
      protected: null,
    });
    return page.more
      ? null
      : page.items.filter((b) => covers(full(b.name), own)).length;
  });
}

/** The rule's required checks, each with its source. */
export function requiredRows(found: Protection.Val | null): RequiredRow[] {
  const c = found?.rule.checks;
  if (c === null || c === undefined) return [];
  return c.contexts.map((context) => ({
    context,
    source: c.runner.includes(context) ? "runner" : "any",
  }));
}

/** How a change lands under the rule; a new rule's when there's none. */
export function landsBy(found: Protection.Val | null): Lands {
  const { reviews } = ruleOf(found);
  return reviews === null ? "push" : approvalsOf(reviews);
}

/** Writes the parts of `pattern`'s rule that one form holds; every other part goes back as it's stored. Answers what was kept. */
export async function saveParts(
  s: Services,
  r: FoundRepo,
  pattern: string,
  found: Protection.Val | null,
  parts: Partial<Omit<Protection.Rule, "bypass" | "bypassTeams">>,
): Promise<Protection.Val> {
  return putRule(s, r, pattern, { ...ruleOf(found), ...parts });
}

/** Writes `pattern`'s rule with `rows` as its required checks. */
export async function saveRule(
  s: Services,
  r: FoundRepo,
  pattern: string,
  found: Protection.Val | null,
  rows: RequiredRow[],
  strict: boolean,
  /** Whether they hold a new branch too; undefined leaves it as it's stored. */
  onCreate?: boolean,
): Promise<Protection.Val> {
  return saveParts(s, r, pattern, found, {
    ...(onCreate === undefined ? {} : { checksOnCreate: onCreate }),
    checks:
      rows.length > 0
        ? {
            strict,
            contexts: rows.map((x) => x.context),
            runner: rows
              .filter((x) => x.source === "runner")
              .map((x) => x.context),
          }
        : null,
  });
}

/** The rule's merge queue as the form shows it; GitHub's defaults when it has none. */
export function queueView(found: Protection.Val | null): {
  on: boolean;
  form: QueueForm;
} {
  const q = found?.rule.mergeQueue ?? null;
  if (q === null) return { on: false, form: QUEUE_DEFAULTS };
  const { method, timeout, maxBuild, maxMerge, minMerge, minWait } = q;
  return {
    on: true,
    form: { method, timeout, maxBuild, maxMerge, minMerge, minWait },
  };
}

/** Writes `pattern`'s rule with its merge queue `queue`, or none. */
export async function saveQueue(
  s: Services,
  r: FoundRepo,
  pattern: string,
  found: Protection.Val | null,
  queue: QueueForm | null,
): Promise<void> {
  await saveParts(s, r, pattern, found, {
    mergeQueue: queue === null ? null : { ...queue, grouping: "ALLGREEN" },
  });
}

/** Someone who may skip the rule's pull request and approvals, as the page names them. */
export type Skipper =
  | { readonly kind: "account"; readonly id: number; readonly user: User }
  | { readonly kind: "team"; readonly id: number; readonly name: string };

export interface SkipView {
  /** Who turned the rule off, by name; null while it's on, or when nobody is known to have. */
  readonly offBy: User | null;
  readonly skippers: readonly Skipper[];
  /** The organization's teams that aren't on the list, to choose from: its first page. */
  readonly teams: readonly { readonly slug: string; readonly name: string }[];
}

type TeamsAnswer = Awaited<ReturnType<typeof Tenant.teamsWhich>>;

/** Those teams as they're called now; null when the viewer can't be told. */
async function teamsNow(
  s: Services,
  r: FoundRepo,
  ids: readonly number[],
): Promise<TeamsAnswer["teams"] | null> {
  const answer = await orNull(
    onTenant(s, "tenant teams which", (t) =>
      Tenant.teamsWhich(t, { tenantId: r.view.repo.tenantId }, { ids }),
    ),
  );
  return answer?.teams ?? null;
}

/** Who may skip the rule, by name, and the teams that could be added. */
export async function skipView(
  s: Services,
  r: FoundRepo,
  found: Protection.Val | null,
): Promise<SkipView> {
  const rule = ruleOf(found);
  const [who, page] = await Promise.all([
    people(s, [
      ...(rule.off?.byId == null ? [] : [rule.off.byId]),
      ...rule.bypass,
    ]),
    orNull(
      onTenant(s, "tenant teams", (t) =>
        Tenant.teams(
          t,
          { tenantId: r.view.repo.tenantId },
          { after: 0, limit: TEAMS_OFFERED },
        ),
      ),
    ),
  ]);
  const names = new Map(page?.teams.map((t) => [t.teamId, t.name]));
  const rest = rule.bypassTeams.filter((t) => !names.has(t.id));
  if (rest.length > 0)
    for (const t of (await teamsNow(
      s,
      r,
      rest.map((x) => x.id),
    )) ?? [])
      names.set(t.teamId, t.name);
  const listed = new Set(rule.bypassTeams.map((t) => t.id));
  return {
    offBy: rule.off?.byId == null ? null : who(rule.off.byId),
    skippers: [
      ...rule.bypass.map((id): Skipper => ({
        kind: "account",
        id,
        user: who(id),
      })),
      ...rule.bypassTeams.map((t): Skipper => ({
        kind: "team",
        id: t.id,
        name: names.get(t.id) ?? t.slug,
      })),
    ],
    teams: (page?.teams ?? [])
      .filter((t) => !listed.has(t.teamId))
      .map((t) => ({ slug: t.slug, name: t.name })),
  };
}

/** One change to who may skip the rule. */
export type SkipEdit =
  | { readonly kind: "add-account"; readonly login: string }
  | { readonly kind: "add-team"; readonly slug: string }
  | {
      readonly kind: "remove";
      readonly of: Skipper["kind"];
      readonly id: number;
    };

/** Writes `pattern`'s rule with one person, agent or team more or fewer who may skip it. */
export async function saveSkip(
  s: Services,
  r: FoundRepo,
  pattern: string,
  found: Protection.Val | null,
  edit: SkipEdit,
): Promise<void> {
  const rule = ruleOf(found);
  const gone = (kind: Skipper["kind"], id: number): boolean =>
    edit.kind === "remove" && edit.of === kind && edit.id === id;
  const added =
    edit.kind === "add-account" ? [await accountIdOf(s, edit.login)] : [];
  await putRule(
    s,
    r,
    pattern,
    {
      ...rule,
      bypass: [...new Set([...rule.bypass, ...added])].filter(
        (id) => !gone("account", id),
      ),
      bypassTeams: rule.bypassTeams.filter((t) => !gone("team", t.id)),
    },
    edit.kind === "add-team" ? [edit.slug] : [],
  );
}

/** Takes `pattern`'s own rule away. */
export const removeRule = (
  s: Services,
  r: FoundRepo,
  pattern: string,
): Promise<void> =>
  onRepo(s, "repo protection delete", (a) =>
    ProtectionClient.deleteRule(a, r.repoId, full(pattern)),
  );

const orNull = <T>(p: Promise<T>): Promise<T | null> =>
  p.catch((e: unknown) => {
    if (e instanceof HttpError && e.status < 500) return null;
    throw e;
  });

async function onTenant<T>(
  s: Services,
  what: string,
  f: (t: Tenant.DomainAccess) => Promise<T>,
): Promise<T> {
  const e = await s.env();
  return s.withSeal((on) => {
    s.budget.spend(what);
    return f({ TenantDomain: e.TenantDomain, token: on ?? undefined });
  });
}

/**
 * Writes the rule whole. Repo takes its teams by slug and keeps them by id, so each goes back by the slug it
 * has now: by the one it had when it was added, a team renamed since would stop every save.
 */
async function putRule(
  s: Services,
  r: FoundRepo,
  pattern: string,
  rule: Protection.Rule,
  addTeams: readonly string[] = [],
  on?: boolean,
): Promise<Protection.Val> {
  const teams = rule.bypassTeams;
  const now = new Map(
    (teams.length === 0
      ? null
      : await teamsNow(
          s,
          r,
          teams.map((t) => t.id),
        )
    )?.map((t) => [t.teamId, t.slug]),
  );
  const { off: _, ...parts } = rule;
  const write: Protection.RuleWrite = {
    ...parts,
    ...(on === undefined ? {} : { on }),
    bypassTeams: [
      ...new Set([...teams.map((t) => now.get(t.id) ?? t.slug), ...addTeams]),
    ],
  };
  return onRepo(s, "repo protection put", (a) =>
    ProtectionClient.putRule(a, r.repoId, full(pattern), write),
  );
}
