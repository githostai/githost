// Telling an environment's reviewers that a run's jobs wait for them, and that they don't any more
// (githost#579). One ask for a run and an environment, however many of its jobs wait there: a matrix that
// deploys everywhere is one line in each reviewer's Inbox, on the run. It's looked at each time the run
// settles (ci-jobs-ops.ts settleRun): what's asked is compared with who was told, so a reviewer added or
// taken off, an approval, a rejection, a cancel and an environment deleted all come to the same.
//
// Reviewers who can't approve this run aren't asked, as far as an account's id tells: its page says why
// to whoever opens it.
import { isAgentId } from "@githost/directory/read";
import * as DeploymentsSql from "../deployments/deployments-sql.ts";
import type * as Deployments from "../deployments/deployments.ts";
import * as RecordEvent from "../events/record.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import * as CiReviewsSql from "./ci-reviews-sql.ts";
import * as CiReviewsWho from "./ci-reviews-who.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";

const same = (
  a: readonly Deployments.Reviewer[],
  b: readonly Deployments.Reviewer[],
): boolean =>
  a.length === b.length &&
  a.every((x) => b.some((y) => x.kind === y.kind && x.id === y.id));

/** In the caller's transaction, once the run's jobs stand as they will. */
function tellReviewers(
  context: Repo.Context,
  run: Ci.RunVal,
  now: number,
): void {
  const { sql } = context;
  const asks = CiReviewsSql.selectAsks(sql, run.runId);
  const all = CiReviewsSql.selectOfRun(sql, run.runId);
  const waits = new Set(
    all.filter((r) => r.state === "waiting").map((r) => r.environment),
  );
  if (asks.length === 0 && waits.size === 0) return;
  const wanted = new Map(
    [...waits].flatMap((name) => {
      const env = DeploymentsSql.selectEnvironment(sql, name);
      return env === undefined || env.rules.reviewers.length === 0
        ? []
        : [[env.name, env.rules] as const];
    }),
  );
  for (const ask of asks) {
    const rules = wanted.get(ask.environment);
    if (rules !== undefined && same(rules.reviewers, ask.reviewers)) {
      wanted.delete(ask.environment);
      continue;
    }
    CiReviewsSql.deleteAsk(sql, run.runId, ask.environment);
    // Whoever approved or rejected it last has seen that it's over.
    const last = all
      .filter(
        (r) =>
          r.environment === ask.environment &&
          r.by !== null &&
          (r.decidedAt ?? 0) >= ask.askedAt,
      )
      .toSorted((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0))[0];
    record(context, run, "runs.reviewed", ask, last?.by ?? null, [], now);
  }
  for (const [environment, rules] of wanted) {
    const ask = { environment, reviewers: rules.reviewers, askedAt: now };
    CiReviewsSql.insertAsk(sql, run.runId, ask);
    const starters = CiReviewsWho.startersOf(sql, run);
    const side = [
      ...new Set(starters.flatMap((s) => [...CiReviewsWho.lineOf(s)])),
    ];
    record(
      context,
      run,
      "runs.review_requested",
      ask,
      run.triggeringActor,
      // With no self review nobody of theirs may; without it, only an agent among them may not.
      rules.preventSelfReview ? side : side.filter(isAgentId),
      now,
    );
  }
}

/** What the ask's reviewers hear: that a job waits for them, or that none does. */
function record(
  context: Repo.Context,
  run: Ci.RunVal,
  type: "runs.review_requested" | "runs.reviewed",
  ask: CiReviewsSql.Ask,
  actor: Repo.Actor | null,
  except: readonly number[],
  now: number,
): void {
  RecordEvent.event(
    context,
    {
      type,
      actor,
      subject: { kind: "run", id: String(run.runId) },
      payload: {
        workflowId: run.workflowId,
        runNumber: run.runNumber,
        attempt: run.attempt,
        headOid: run.headOid,
        environment: ask.environment,
        // A line of its own for each environment: one may be approved while another waits.
        line: String(run.runId) + ":" + ask.environment,
        asked: String(ask.askedAt),
        tell: ask.reviewers.flatMap((r) =>
          r.kind === "team" || except.includes(r.id)
            ? []
            : [
                {
                  accountId: r.id,
                  reason: "approval_requested" as const,
                  // Whoever started it may be who approves it.
                  ...(type === "runs.reviewed" ? {} : { mine: true }),
                },
              ],
        ),
        teams: ask.reviewers.flatMap((r) => (r.kind === "team" ? [r.id] : [])),
        except,
      },
    },
    now,
    CiRunsSql.selectBy(context.sql, context.entity.repoId, run.runId),
  );
}

export { tellReviewers as tell };
