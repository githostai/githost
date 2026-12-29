// An environment's rules as its settings pages read and write them (githost#579), and a run's jobs that
// wait at one as the run's page shows them: on repo's deployments and CI clients with the viewer's seal,
// each account and team named. The Repo decides who may.
//
// Bounds, in subrequests:
// - environmentsList 3: the environments, then their reviewers (the directory) and teams (the Tenant).
// - environmentView 7: the environment, its secrets and its variables, the organization's teams and whoever administers
//   the repository (the Tenant, 3), then their names.
// - saveRules 2, and 1 to 2 for a reviewer added (the login's id; Repo's own check is its own).
// - runReviews 5: what waits and was decided, then the names (1), the teams (1), and what would go out to
//   the first two environments (1 each).
import { HttpError } from "@githost/lib/http-error";
import type * as Ci from "@githost/repo/ci";
import * as CiClient from "@githost/repo/ci-client";
import * as DeploymentsClient from "@githost/repo/deployments-client";
import type * as Deployments from "@githost/repo/deployments";
import * as Tenant from "@githost/repo/tenant";
import { accountIdOf } from "../account/org-settings";
import { ApiError } from "../api-error";
import type { Commit, Compare } from "../api";
import type { User } from "../collab";
import type { Services } from "../services/request";
import { onRepo, people, type People } from "./collab";
import { ENVIRONMENTS_LISTED } from "./deployments";
import type { FoundRepo } from "./page";

/** Someone who approves what deploys to an environment. */
export type Reviewer =
  | { readonly kind: "account"; readonly id: number; readonly user: User }
  | {
      readonly kind: "team";
      readonly id: number;
      /** As people write it, `@org/team`; a team the viewer isn't shown by its number. */
      readonly name: string;
    };

/** An environment's rules, their people named. */
export interface Rules extends Omit<Deployments.EnvironmentRules, "reviewers"> {
  readonly reviewers: readonly Reviewer[];
}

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

const ownerOf = (name: string): string => name.split("/")[0] ?? name;

/** Those teams' names, for whoever may see them (1, or none when there are no teams). */
async function teamsNamed(
  s: Services,
  found: FoundRepo,
  ids: readonly number[],
): Promise<(id: number) => string> {
  const asked = [...new Set(ids)].slice(0, 100);
  const read =
    asked.length === 0
      ? null
      : await orNull(
          onTenant(s, "tenant teams which", (t) =>
            Tenant.teamsWhich(
              t,
              { tenantId: found.view.repo.tenantId },
              { ids: asked },
            ),
          ),
        );
  const slugs = new Map(read?.teams.map((t) => [t.teamId, t.slug]));
  const owner = ownerOf(found.detail.name);
  return (id) => {
    const slug = slugs.get(id);
    return slug === undefined
      ? `team ${String(id)} of ${owner}`
      : `@${owner}/${slug}`;
  };
}

const idsOf = (
  rules: readonly Deployments.EnvironmentRules[],
  kind: Deployments.Reviewer["kind"],
): number[] =>
  rules.flatMap((r) =>
    r.reviewers.filter((x) => x.kind === kind).map((x) => x.id),
  );

const rulesOf = (
  r: Deployments.EnvironmentRules,
  who: People,
  team: (id: number) => string,
): Rules => ({
  ...r,
  reviewers: r.reviewers.map((x) =>
    x.kind === "account"
      ? { kind: "account", id: x.id, user: who(x.id) }
      : { kind: "team", id: x.id, name: team(x.id) },
  ),
});

/** An environment as the settings list shows it. */
export interface EnvironmentListed {
  readonly name: string;
  readonly rules: Rules;
}

export async function environmentsList(
  s: Services,
  found: FoundRepo,
): Promise<{
  readonly items: readonly EnvironmentListed[];
  readonly total: number;
}> {
  const list = await onRepo(s, "repo environments", (a) =>
    DeploymentsClient.listEnvironments(a, found.repoId, {
      limit: ENVIRONMENTS_LISTED,
    }),
  );
  const rules = list.items.map((e) => e.rules);
  const [who, team] = await Promise.all([
    people(s, idsOf(rules, "account")),
    teamsNamed(s, found, idsOf(rules, "team")),
  ]);
  return {
    items: list.items.map((e) => ({
      name: e.name,
      rules: rulesOf(e.rules, who, team),
    })),
    total: list.total,
  };
}

/** What an environment's own settings page shows. */
export interface EnvironmentView {
  readonly name: string;
  readonly rules: Rules;
  /** Its secrets' names. */
  readonly secrets: readonly string[];
  /** Its variables' names. */
  readonly variables: readonly string[];
  /** The organization's teams, to choose from; [] for a person's repository. */
  readonly teams: readonly { readonly slug: string; readonly name: string }[];
  /** Who administers the repository, so may change all of this, people first; and whether there are more. */
  readonly admins: readonly User[];
  readonly moreAdmins: boolean;
}

/** How many of the repository's administrators the page names. */
const ADMINS_LISTED = 20;

const environmentOf = (
  s: Services,
  repoId: number,
  name: string,
): Promise<Deployments.EnvironmentVal> =>
  onRepo(s, "repo environment", (a) =>
    DeploymentsClient.getEnvironment(a, repoId, name),
  );

/** The environment, or undefined where there's none of that name. */
export async function environmentView(
  s: Services,
  found: FoundRepo,
  name: string,
): Promise<EnvironmentView | undefined> {
  const { repoId } = found;
  const ref = { tenantId: found.view.repo.tenantId };
  const environment = await environmentOf(s, repoId, name).catch(
    (e: unknown) => {
      if (e instanceof HttpError && e.status === 404) return undefined;
      throw e;
    },
  );
  if (environment === undefined) return undefined;
  const [secrets, variables, teams, admins] = await Promise.all([
    onRepo(s, "repo ci secrets", (a) =>
      CiClient.listSecrets(a, repoId, name, 100, 0),
    ),
    onRepo(s, "repo ci variables", (a) =>
      CiClient.listVariables(a, repoId, name, 100, 0),
    ),
    orNull(
      onTenant(s, "tenant teams", (t) =>
        Tenant.teams(t, ref, { after: 0, limit: 100 }),
      ),
    ),
    orNull(
      onTenant(s, "tenant people by role", (t) =>
        Tenant.peopleByRole(t, ref, {
          repoId,
          role: "admin",
          after: null,
          limit: ADMINS_LISTED,
        }),
      ),
    ),
  ]);
  const administer = admins?.groups.find((g) => g.role === "admin");
  const adminIds = administer?.people.map((p) => p.accountId) ?? [];
  const known = new Map(teams?.teams.map((t) => [t.teamId, t.slug]));
  const unknown = idsOf([environment.rules], "team").filter(
    (id) => !known.has(id),
  );
  const [who, named] = await Promise.all([
    people(s, [...idsOf([environment.rules], "account"), ...adminIds]),
    teamsNamed(s, found, unknown),
  ]);
  const owner = ownerOf(found.detail.name);
  return {
    name: environment.name,
    rules: rulesOf(environment.rules, who, (id) => {
      const slug = known.get(id);
      return slug === undefined ? named(id) : `@${owner}/${slug}`;
    }),
    secrets: secrets.secrets.map((x) => x.name),
    variables: variables.variables.map((x) => x.name),
    teams: teams?.teams.map((t) => ({ slug: t.slug, name: t.name })) ?? [],
    admins: adminIds.map(who),
    moreAdmins: administer !== undefined && administer.next !== null,
  };
}

/** What one form on the page changes: the rest stays as stored. */
export type RulesEdit =
  | { readonly kind: "add-account"; readonly login: string }
  | { readonly kind: "add-team"; readonly slug: string }
  | { readonly kind: "remove"; readonly reviewer: Deployments.Reviewer }
  | { readonly kind: "self"; readonly preventSelfReview: boolean }
  | { readonly kind: "wait"; readonly waitMinutes: number }
  | {
      readonly kind: "refs";
      readonly refs: Deployments.EnvironmentPut["refs"];
    };

async function teamIdOf(
  s: Services,
  found: FoundRepo,
  slug: string,
): Promise<number> {
  const { teams } = await onTenant(s, "tenant teams which", (t) =>
    Tenant.teamsWhich(
      t,
      { tenantId: found.view.repo.tenantId },
      { slugs: [slug] },
    ),
  );
  const id = teams.find((x) => x.slug === slug)?.teamId;
  if (id === undefined)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `there's no team ${slug}`,
    });
  return id;
}

/** Whether the repository has an environment of that name (1). */
export async function hasEnvironment(
  s: Services,
  repoId: number,
  name: string,
): Promise<boolean> {
  try {
    await environmentOf(s, repoId, name);
    return true;
  } catch (e) {
    if (!(e instanceof HttpError) || e.status !== 404) throw e;
    return false;
  }
}

/** Make the environment `name`, for any branch or only `refs`; one that's there stays as it is. */
export async function makeEnvironment(
  s: Services,
  repoId: number,
  name: string,
  refs: Deployments.RefPolicyPut | null = null,
): Promise<void> {
  if (!(await hasEnvironment(s, repoId, name)))
    await onRepo(s, "repo environment put", (a) =>
      DeploymentsClient.putEnvironment(a, repoId, name, {
        waitMinutes: 0,
        preventSelfReview: false,
        reviewers: [],
        refs,
      }),
    );
}

export async function saveRules(
  s: Services,
  found: FoundRepo,
  name: string,
  edit: RulesEdit,
): Promise<void> {
  const added: Deployments.Reviewer[] =
    edit.kind === "add-account"
      ? [{ kind: "account", id: await accountIdOf(s, edit.login) }]
      : edit.kind === "add-team"
        ? [{ kind: "team", id: await teamIdOf(s, found, edit.slug) }]
        : [];
  const { rules } = await environmentOf(s, found.repoId, name);
  const is = (a: Deployments.Reviewer, b: Deployments.Reviewer): boolean =>
    a.kind === b.kind && a.id === b.id;
  const put: Deployments.EnvironmentPut = {
    waitMinutes: edit.kind === "wait" ? edit.waitMinutes : rules.waitMinutes,
    preventSelfReview:
      edit.kind === "self" ? edit.preventSelfReview : rules.preventSelfReview,
    reviewers: [
      ...rules.reviewers.filter(
        (r) => edit.kind !== "remove" || !is(r, edit.reviewer),
      ),
      ...added.filter((r) => !rules.reviewers.some((x) => is(x, r))),
    ],
    refs:
      edit.kind === "refs"
        ? edit.refs
        : rules.refs === null || rules.refs === "protected"
          ? rules.refs
          : "patterns",
  };
  await onRepo(s, "repo environment put", (a) =>
    DeploymentsClient.putEnvironment(a, found.repoId, name, put),
  );
}

export const addRef = async (
  s: Services,
  repoId: number,
  name: string,
  policy: Deployments.RefPolicyPut,
): Promise<void> => {
  await onRepo(s, "repo environment ref", (a) =>
    DeploymentsClient.addRef(a, repoId, name, policy),
  );
};

export const removeRef = async (
  s: Services,
  repoId: number,
  name: string,
  id: number,
): Promise<void> => {
  await onRepo(s, "repo environment ref", (a) =>
    DeploymentsClient.removeRef(a, repoId, name, id),
  );
};

export const deleteEnvironment = (
  s: Services,
  repoId: number,
  name: string,
): Promise<void> =>
  onRepo(s, "repo environment delete", (a) =>
    DeploymentsClient.deleteEnvironment(a, repoId, name),
  );

// ---- a run's jobs that wait ----

/** What would go out to an environment, against what's there now. */
export type GoesOut =
  /** Nothing is there. */
  | { readonly kind: "first" }
  /** It can't be worked out here: the compare page can. */
  | { readonly kind: "unknown"; readonly from: string }
  | {
      readonly kind: "changes";
      readonly from: string;
      readonly at: number;
      /** Commits it has that aren't there yet, the newest first, and how many. */
      readonly commits: readonly Commit[];
      readonly ahead: number;
      /** Commits that are there and it doesn't have. */
      readonly behind: number;
    };

/** One environment that jobs of the run wait at. */
export interface WaitingAt {
  readonly environmentId: number;
  readonly name: string;
  readonly rules: Rules;
  readonly jobs: readonly {
    readonly id: number;
    readonly askedAt: number;
    readonly approved: boolean;
  }[];
  /** Why the viewer can't approve them; null when they can. */
  readonly whyNot: string | null;
  readonly goesOut: GoesOut;
}

/** One approval or rejection. */
export interface Decided {
  readonly jobId: number;
  readonly environment: string;
  readonly rejected: boolean;
  readonly by: User;
  readonly note: string;
  readonly at: number;
}

export interface RunReviews {
  readonly waiting: readonly WaitingAt[];
  readonly decided: readonly Decided[];
}

/** Commits the page names of those that would go out. */
export const GOES_OUT_LISTED = 5;
/** Environments whose changes the page works out, one read each. */
const COMPARED = 2;

async function goesOut(
  s: Services,
  repo: string,
  w: Ci.WaitingAt,
  head: string,
  compared: boolean,
): Promise<GoesOut> {
  const { last } = w;
  if (last === null) return { kind: "first" };
  if (last.sha === head)
    return {
      kind: "changes",
      from: last.sha,
      at: last.at,
      commits: [],
      ahead: 0,
      behind: 0,
    };
  if (!compared) return { kind: "unknown", from: last.sha };
  try {
    const code = await s.code();
    const c: Compare = await code.compare(repo, {
      base: last.sha,
      head,
      files: false,
    });
    return {
      kind: "changes",
      from: last.sha,
      at: last.at,
      // Compare lists the oldest first, a page: the newest are on it unless there are more than that.
      commits:
        c.totalCommits > c.commits.length
          ? []
          : [...c.commits].reverse().slice(0, GOES_OUT_LISTED),
      ahead: c.aheadBy,
      behind: c.behindBy,
    };
  } catch (e) {
    // Too far apart to walk here, or a commit that's gone.
    if (e instanceof ApiError && e.status < 500)
      return { kind: "unknown", from: last.sha };
    throw e;
  }
}

/** What waits at the run's environments, and who approved or rejected what. */
export async function runReviews(
  s: Services,
  found: FoundRepo,
  runId: number,
  head: string,
): Promise<RunReviews> {
  const read = await onRepo(s, "repo ci reviews", (a) =>
    CiClient.getReviews(a, found.repoId, runId),
  );
  const rules = read.waiting.map((w) => w.environment.rules);
  const [who, team, out] = await Promise.all([
    people(s, [
      ...idsOf(rules, "account"),
      ...read.decided.flatMap((d) => (d.by === null ? [] : [d.by.accountId])),
    ]),
    teamsNamed(s, found, idsOf(rules, "team")),
    Promise.all(
      read.waiting.map((w, i) =>
        goesOut(s, found.detail.name, w, head, i < COMPARED),
      ),
    ),
  ]);
  return {
    waiting: read.waiting.map((w, i) => ({
      environmentId: w.environment.environmentId,
      name: w.environment.name,
      rules: rulesOf(w.environment.rules, who, team),
      jobs: w.jobs.map((j) => ({
        id: j.jobId,
        askedAt: j.askedAt,
        approved: j.state === "approved",
      })),
      whyNot: w.whyNot,
      goesOut: out[i] ?? { kind: "first" },
    })),
    decided: read.decided.flatMap((d) =>
      d.by === null || d.decidedAt === null
        ? []
        : [
            {
              jobId: d.jobId,
              environment: d.environment,
              rejected: d.state === "rejected",
              by: who(d.by.accountId),
              note: d.note,
              at: d.decidedAt,
            },
          ],
    ),
  };
}

export async function decideReviews(
  s: Services,
  repoId: number,
  runId: number,
  decision: Ci.ReviewDecision,
): Promise<void> {
  await onRepo(s, "repo ci reviews decide", (a) =>
    CiClient.decideReviews(a, repoId, runId, decision),
  );
}
