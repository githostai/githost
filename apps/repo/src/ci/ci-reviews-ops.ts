// An environment's rules at a job's turn (githost#579): which refs may deploy there, how long a job
// waits, and who approves it.
//
// A job the planner says is ready stays `waiting` while its rules hold it, with a row in ci_reviews: it
// has no place in a concurrency group and no machine, and every step of its run says it's ready again.
// So the rules are looked at as they stand when it goes, never as they stood when it was asked about, and
// again as it leaves for a machine, since it may queue long in between (ci-reviews-again.ts). An
// approval is one job's (so one attempt's, at the run's commit), and is used up as it goes. Each run
// waiting on time is stepped again when that's up (`until`).
//
// The rules hold for every run, one that's given no secrets too: a job of its may still reach what's
// deployed, from a person's own computer say.
import * as Acts from "../acts/acts.ts";
import * as ActsSql from "../acts/acts-sql.ts";
import { HttpError } from "@githost/lib/http-error";
import * as DeploymentsSql from "../deployments/deployments-sql.ts";
import type * as Deployments from "../deployments/deployments.ts";
import { MAX_WAITING } from "../deployments/deployments-routes.ts";
import * as ProtectionSql from "../protection/protection-sql.ts";
import type * as Issues from "../issues/issues.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import { covers, matchesAny } from "../repo/patterns.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";
import * as CiJobsOps from "./ci-jobs-ops.ts";
import type * as Plans from "./ci-plans.ts";
import * as CiPlansSql from "./ci-plans-sql.ts";
import * as CiReviewsSql from "./ci-reviews-sql.ts";
import * as CiReviewsWho from "./ci-reviews-who.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";

const MINUTE = 60_000;
/** A job nobody approves in this long fails (GitHub's 30 days). */
const UNREVIEWED_MS = 30 * 24 * 60 * MINUTE;
/** At most this many characters with an approval or a rejection. */
const MAX_NOTE = 2000;

const bad = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};
const no = (message: string): never => {
  throw new HttpError({ status: 403, type: "forbidden", message });
};

/** What a job at its environment is told: go on, wait (looked at again at `until`), or why it can't. */
type ReviewsGate =
  | {
      readonly kind: "go";
      /** Undefined where there's none of the name. */
      readonly environment: Deployments.EnvironmentVal | undefined;
    }
  | { readonly kind: "wait"; readonly until: number }
  | { readonly kind: "refused"; readonly why: string };

// ---- the refs that may deploy ----

const HEADS = "refs/heads/";
const TAGS = "refs/tags/";

/** Whether `p` lets the run's ref deploy. A pull request's is `refs/pull/<n>/merge`, never its branch. */
const lets = (p: Deployments.RefPolicy, ref: string): boolean =>
  p.type === "tag"
    ? ref.startsWith(TAGS) && matchesAny(ref, [TAGS + p.name])
    : !ref.startsWith(TAGS) && matchesAny(ref, [p.name]);

/** A ref in words: a branch's or a tag's name, or which pull request. */
const refWords = (ref: string): string => {
  const pull = /^refs\/pull\/(\d+)\//.exec(ref)?.[1];
  if (pull !== undefined) return "pull request #" + pull;
  return ref === "" ? "none" : ref.replace(/^refs\/(heads|tags)\//, "");
};

/**
 * Why `plan`'s run may not deploy to `env`, or undefined. Its own ref has to be one the environment takes, and for a
 * run that another one started, so does that one's. Such a run is always at the default branch, and what it deploys is
 * mostly what the first one built (githost#1192). GitHub looks at its own ref alone.
 */
function refused(
  sql: Repo.Context["sql"],
  env: Deployments.EnvironmentVal,
  plan: Plans.Run,
): string | undefined {
  if (env.rules.refs === null) return undefined;
  const ref = refOf(plan);
  const from = CiDispatchSql.selectRegistering(sql, plan.runId, plan.attempt)
    ?.body.after?.ref;
  const why =
    refRefused(sql, env, ref, "this run is for " + refWords(ref)) ??
    (from === undefined
      ? undefined
      : refRefused(
          sql,
          env,
          from,
          "this run was started by a run for " + refWords(from),
        ));
  if (why === undefined) return undefined;
  const { server_url: origin, repository } = plan.github;
  return typeof origin !== "string" ||
    origin === "" ||
    typeof repository !== "string"
    ? why
    : why +
        ". If that may deploy there, change the environment's rule: " +
        origin +
        "/" +
        repository +
        "/settings/environments/" +
        encodeURIComponent(env.name);
}

/** Why `ref` may not deploy to `env`, or undefined. `whose` says whose ref it is, in a clause. */
function refRefused(
  sql: Repo.Context["sql"],
  env: Deployments.EnvironmentVal,
  ref: string,
  whose: string,
): string | undefined {
  const { refs } = env.rules;
  if (refs === null) return undefined;
  const only = (which: string): string =>
    env.name + " takes deployments only from " + which + ", and " + whose;
  if (refs === "protected")
    return ref.startsWith(HEADS) &&
      ProtectionSql.applied(sql).some((r) => covers(ref, r))
      ? undefined
      : only("branches that a branch rule protects");
  if (refs.policies.some((p) => lets(p, ref))) return undefined;
  return refs.policies.length === 0
    ? env.name + " takes deployments from no branch or tag yet"
    : only(
        refs.policies
          .map((p) => (p.type === "tag" ? "tag " : "") + p.name)
          .join(", "),
      );
}

// ---- a job's turn ----

const refOf = (plan: Plans.Run): string => {
  const ref = plan.github["ref"];
  return typeof ref === "string" ? ref : "";
};

/**
 * Job `jobId` of `plan`'s run is ready, and names the environment `name`: whether it goes. In the
 * step's transaction.
 */
function gate(
  sql: Repo.Context["sql"],
  plan: Plans.Run,
  jobId: number,
  name: string,
  now: number,
): ReviewsGate {
  const had = CiReviewsSql.select(sql, jobId);
  if (had?.state === "dropped")
    return {
      kind: "refused",
      why:
        "The environment " +
        had.environment +
        " was deleted while this job waited to deploy there",
    };
  const env = DeploymentsSql.selectEnvironment(sql, name);
  const go = (): ReviewsGate => {
    CiReviewsSql.leave(sql, jobId, "passed");
    return { kind: "go", environment: env };
  };
  if (env === undefined) return go();
  const why = refused(sql, env, plan);
  if (why !== undefined) return { kind: "refused", why };
  const { reviewers, waitMinutes } = env.rules;
  if (reviewers.length === 0 && waitMinutes === 0) return go();
  // A name can be worked out from a variable, which may have changed since it was asked about: an
  // approval for one environment is none for another.
  const same = had?.environmentId === env.environmentId ? had : undefined;
  if (
    same === undefined &&
    CiReviewsSql.countWaiting(sql, env.environmentId) >= MAX_WAITING
  )
    return {
      kind: "refused",
      why:
        String(MAX_WAITING) +
        " jobs wait to deploy to " +
        env.name +
        " already. Approve or reject some, then re-run this one",
    };
  // The job's page and its run's say where it would go, and who answered, though nothing ever went.
  if (same === undefined) CiRunsSql.setEnvironment(sql, jobId, env.name, null);
  const at =
    same ??
    CiReviewsSql.insert(
      sql,
      {
        jobId,
        runId: plan.runId,
        environmentId: env.environmentId,
        environment: env.name,
      },
      now,
    );
  if (reviewers.length > 0 && at.state !== "approved") {
    const until = at.askedAt + UNREVIEWED_MS;
    return now >= until
      ? {
          kind: "refused",
          why: "Nobody approved this deployment to " + env.name + " in 30 days",
        }
      : { kind: "wait", until };
  }
  if (reviewers.length === 0) CiReviewsSql.needNobody(sql, jobId);
  const until = at.askedAt + waitMinutes * MINUTE;
  return now < until ? { kind: "wait", until } : go();
}

/** Whether what let `job` go would let it go now: the same environment, with the same rules, for its refs. */
function stands(
  sql: Repo.Context["sql"],
  plan: Plans.Run,
  { name, id, rules }: Plans.Environment,
): boolean {
  const env = DeploymentsSql.selectEnvironment(sql, name);
  // It met no rules, since there was no environment: one made since may have some.
  if (id === undefined) return env === undefined;
  return (
    env?.environmentId === id &&
    JSON.stringify(env.rules) === rules &&
    refused(sql, env, plan) === undefined
  );
}

/** Whether the environment a job met has been deleted, whatever has its name now. */
const gone = (sql: Repo.Context["sql"], to: Plans.Environment): boolean =>
  DeploymentsSql.selectEnvironment(sql, to.name)?.environmentId !== to.id;

// ---- who may approve ----

/** Whether `by` is `starter`, or an agent above or below it. */
const inLine = (by: CiReviewsWho.Side, starter: CiReviewsWho.Side): boolean =>
  by.accountId === starter.accountId ||
  (starter.ownerId !== null &&
    ((by.accountId !== null && starter.chain.includes(by.accountId)) ||
      (starter.accountId !== null && by.chain.includes(starter.accountId))));

/**
 * Why `answer`'s caller can't approve what `run` deploys to an environment with these rules, or
 * undefined. An agent counts only as itself: never for its person, nor for a team its person is on, nor
 * for a run it or an agent above or below it set going. With `preventSelfReview`, nobody approves who
 * answers to the same people as whoever set it going, or whom they answer to.
 */
function whyNot(
  sql: Repo.Context["sql"],
  rules: Deployments.EnvironmentRules,
  run: Ci.RunVal,
  answer: Pick<CanAnswer, "act" | "teams" | "inside">,
): string | undefined {
  const { act } = answer;
  const id = act.accountId;
  if (
    id === null ||
    act.job !== null ||
    act.hook !== null ||
    act.credential.kind === "job" ||
    act.credential.kind === "mod" ||
    act.credential.kind === "service"
  )
    return "a workflow or a mod can't approve a deployment: a reviewer does";
  const agent = Acts.kindOf(act) === "agent";
  const named = rules.reviewers.some((r) =>
    r.kind === "account" ? r.id === id : !agent && answer.teams.includes(r.id),
  );
  if (!named || !answer.inside)
    return agent
      ? "you aren't one of this environment's reviewers. Naming your person, or a team, doesn't name you"
      : "you aren't one of this environment's reviewers";
  const starters = CiReviewsWho.startersOf(sql, run);
  if (agent && starters.some((s) => inLine(act, s)))
    return "an agent can't approve a run that it, or an agent above or below it, started";
  if (rules.preventSelfReview) {
    const mine = CiReviewsWho.lineOf(act);
    if (
      starters.some((s) => [...CiReviewsWho.lineOf(s)].some((x) => mine.has(x)))
    )
      return "this environment doesn't let whoever started a run, or anyone on their side, approve it";
  }
  return undefined;
}

// ---- approving and rejecting ----

const runOf = (context: Repo.Context, runId: number): Ci.RunVal => {
  const run = CiRunsSql.selectRun(context.sql, context.entity.repoId, runId);
  if (run === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "no workflow run " + String(runId),
    });
  return run;
};

/**
 * GET /ci/runs/:id/reviews: the jobs that wait at an environment, by environment, with whether the
 * caller may approve them, and every approval and rejection there was. `answer` is undefined for a
 * visitor.
 */
function list(
  context: Repo.Context,
  answer: CanAnswer | undefined,
  runId: number,
): Ci.Reviews {
  const { sql } = context;
  const run = runOf(context, runId);
  const all = CiReviewsSql.selectOfRun(sql, runId);
  const waiting = new Map<number, Ci.WaitingAt>();
  for (const r of all) {
    if (r.state !== "waiting" && r.state !== "approved") continue;
    const env =
      waiting.get(r.environmentId)?.environment ??
      DeploymentsSql.selectEnvironment(sql, r.environment);
    if (env === undefined) continue;
    const at = waiting.get(r.environmentId);
    const refused =
      answer === undefined
        ? "sign in to approve it"
        : whyNot(sql, env.rules, run, answer);
    const last = DeploymentsSql.standing(sql, env.name);
    waiting.set(r.environmentId, {
      environment: env,
      jobs: [...(at?.jobs ?? []), r],
      whyNot: refused ?? null,
      last:
        last === undefined
          ? null
          : { sha: last.sha, at: last.createdAt, url: last.environmentUrl },
    });
  }
  return {
    waiting: [...waiting.values()],
    decided: all.filter((r) => r.by !== null),
  };
}

/**
 * POST /ci/runs/:id/reviews: approve or reject the run's jobs that wait at these environments (`jobs`
 * keeps it to those the caller was shown). All of them or none: 403 where the caller may not, 422 for
 * an environment nothing waits at. An approved job goes at its run's next step; a rejected one fails,
 * with what they wrote.
 */
function decide(
  access: Repo.ContextAccess,
  answer: CanAnswer,
  acting: Issues.Acting,
  runId: number,
  d: Ci.ReviewDecision,
  now: number,
): Ci.Reviews {
  const { context } = access;
  const { sql, storage } = context;
  storage.transactionSync(() => {
    const run = runOf(context, runId);
    const live = CiReviewsSql.selectOfRun(sql, runId).filter(
      (r) =>
        r.state === "waiting" &&
        d.environments.includes(r.environmentId) &&
        (d.jobs === undefined || d.jobs.includes(r.jobId)),
    );
    for (const id of new Set(d.environments)) {
      const here = live.find((r) => r.environmentId === id);
      const env =
        here === undefined
          ? undefined
          : DeploymentsSql.selectEnvironment(sql, here.environment);
      if (env === undefined || env.rules.reviewers.length === 0)
        return bad(
          "no job of this run waits for approval at environment " + String(id),
        );
      const why = whyNot(sql, env.rules, run, answer);
      if (why !== undefined) no(why);
    }
    const act = ActsSql.put(sql, acting.act);
    for (const r of live) {
      CiReviewsSql.decide(
        sql,
        r.jobId,
        d.state,
        acting.actor,
        act,
        d.note,
        now,
      );
      if (d.state === "approved") continue;
      const job = CiRunsSql.selectJob(sql, context.entity.repoId, r.jobId);
      if (job !== undefined && job.status !== "completed")
        CiJobsOps.putFailed(
          access,
          job,
          run,
          {
            title: "Rejected",
            why:
              (acting.act.login ?? "A reviewer") +
              " rejected this deployment to " +
              r.environment +
              (d.note === "" ? "" : ": " + d.note),
          },
          now,
        );
    }
    if (d.state === "rejected") CiJobsOps.settleRun(access, run, now);
    CiPlansSql.armStep(sql, runId, now);
  });
  return list(context, answer, runId);
}

/** POST /ci/runs/:id/reviews's body. */
function parseDecision(body: unknown): Ci.ReviewDecision {
  const get = (k: string): unknown => Reflect.get(Object(body), k);
  const ids = (v: unknown, what: string): readonly number[] =>
    Array.isArray(v) &&
    v.length > 0 &&
    v.length <= MAX_WAITING + 6 &&
    v.every((x): x is number => Number.isSafeInteger(x))
      ? v
      : bad(what + " is a list of ids");
  const state = get("state");
  const note = get("note") ?? "";
  if (state !== "approved" && state !== "rejected")
    return bad("state is approved or rejected");
  if (typeof note !== "string" || note.length > MAX_NOTE)
    return bad("note is at most " + String(MAX_NOTE) + " characters");
  const jobs = get("jobs");
  return {
    environments: ids(get("environments"), "environments"),
    jobs: jobs === undefined ? undefined : ids(jobs, "jobs"),
    state,
    note: note.trim(),
  };
}

/**
 * Environment `environmentId`'s rules changed, or it was deleted (`gone`): the jobs that wait there are
 * looked at again under what stands now. In the caller's transaction.
 */
function rulesChanged(
  sql: Repo.Context["sql"],
  environmentId: number,
  gone: boolean,
  now: number,
): void {
  for (const runId of CiReviewsSql.resetWaiting(sql, environmentId, gone))
    CiPlansSql.armStep(sql, runId, now);
}

export type { ReviewsGate as Gate };
export {
  MAX_NOTE,
  UNREVIEWED_MS,
  decide,
  gate,
  gone,
  list,
  parseDecision,
  rulesChanged,
  stands,
  whyNot,
};
