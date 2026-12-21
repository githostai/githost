// A request whose bearer is a CI job's token (GITHUB_TOKEN) or a mod's run: a seal repo signed (repo's
// mint.ts), not a credential auth knows. api opens it, then its repository says whether it still runs and
// charges the request, in one call: the one subrequest an account's credential costs at auth. The
// seal goes on to that repository as any caller's does, whose can() holds it to its `permissions`.
//
// No mod holds its seal: the hooks Worker runs the mod and calls here for it (docs/contributing/mods.md,
// "Calling out").
import { chargeJob } from "@githost/repo/ci-client";
import { chargeMod } from "@githost/repo/pushhooks-client";
import { sealCacheKey } from "@githost/lib/claims-cache";
import {
  importIssuerKeys,
  openClaims,
  type Job as JobClaims,
  type Mod as ModClaims,
} from "@githost/lib/claims";
import { statusOf } from "@githost/lib/domain-fetch";
import type { Meter, State as RateState } from "@githost/lib/ratelimit";
import {
  VERIFY_PERIOD_S,
  CREDENTIAL_PERIOD_S,
  chargeCredential,
  chargeVerify,
} from "@githost/lib/shed";
import type { Bindings } from "../cloudflare.ts";

/** What repo signs for work of a repository's own: a CI job, or a mod's run. No account. */
type WorkClaims = JobClaims | ModClaims;

/** What such a seal came to: as CallerOutcome, with the job or run in place of a principal. */
type JobOutcome =
  | { readonly kind: "job"; readonly job: WorkClaims; readonly rate: RateState }
  | { readonly kind: "refused" }
  | { readonly kind: "limited"; readonly retryAfter: number }
  | {
      readonly kind: "over";
      readonly job: WorkClaims;
      readonly rate: RateState;
    };

/** The job or run `seal` names; undefined for one that doesn't open, or is another kind. No subrequest. */
async function jobOf(
  env: Bindings,
  seal: string,
  now: number,
): Promise<WorkClaims | undefined> {
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  try {
    const { iss, claims } = await openClaims(seal, { keys, self: "api", now });
    return iss === "repo" && (claims.kind === "job" || claims.kind === "mod")
      ? claims
      : undefined;
  } catch (error) {
    if (statusOf(error) === 401) return undefined;
    throw error;
  }
}

/** Count one request of the job's or run's at its repository, which says too whether it still runs. */
async function chargeWork(
  env: Bindings,
  seal: string,
  work: WorkClaims,
  meter: Meter,
  late = false,
): Promise<RateState> {
  const access = { RepoDomain: env.RepoDomain, token: seal };
  return work.kind === "mod"
    ? await chargeMod(access, work.repoId, meter, late)
    : await chargeJob(access, work.repoId, meter, late);
}

/**
 * Who presents `seal`, if it's a running job or mod. Any other seal is refused: a job's is the only one
 * handed to a client of the API, and a mod's is the hooks Worker's. One that doesn't open is charged to its address, as a wrong token is.
 */
async function authenticateJob(
  env: Bindings,
  seal: string,
  req: {
    readonly ip: string | null;
    readonly meter: Meter;
    /** The request's method: what a mod asks counts as a write unless it only reads. */
    readonly method: string;
    readonly now: number;
  },
): Promise<JobOutcome> {
  const job = await jobOf(env, seal, req.now);
  if (job === undefined)
    return (await chargeVerify(env.VerifyLimiter, req.ip))
      ? { kind: "refused" }
      : { kind: "limited", retryAfter: VERIFY_PERIOD_S };
  if (
    !(await chargeCredential(env.CredentialLimiter, await sealCacheKey(seal)))
  )
    return { kind: "limited", retryAfter: CREDENTIAL_PERIOD_S };
  try {
    // A run that asked for anything but a read is never tried again, so it's judged by the method and
    // not by what a route says it costs.
    const meter =
      job.kind === "mod"
        ? { ...req.meter, write: req.method !== "GET" && req.method !== "HEAD" }
        : req.meter;
    const rate = await chargeWork(env, seal, job, meter);
    return rate.refused === null
      ? { kind: "job", job, rate }
      : { kind: "over", job, rate };
  } catch (error) {
    // It ended, or its repository is gone: the token is no credential any more.
    const status = statusOf(error);
    if (status === 401 || status === 404) return { kind: "refused" };
    throw error;
  }
}

/** Charge the job or run a conditional request that didn't answer 304 (chargeAfter's, for a job). */
async function chargeJobAfter(
  env: Bindings,
  seal: string,
  job: WorkClaims,
): Promise<void> {
  await chargeWork(
    env,
    seal,
    job,
    { resource: "core", cost: 1, write: false, conditional: true },
    true,
  );
}

/**
 * What a job's token reaches by path: its own repository's routes, GraphQL, search and its rate
 * limit, on its seal ("seal"); elsewhere it reads what a signed-out caller does ("stranger"), and
 * has no account to read or change ("refused"). A mod's run reaches less on its seal: a repository's
 * routes, and not GraphQL or search, whose answers no route of its repository's judged.
 */
function jobReach(
  kind: WorkClaims["kind"],
  method: string,
  path: string,
): "seal" | "stranger" | "refused" {
  if (
    /^\/api\/v3\/(repos|repositories)\//.test(path) ||
    /^\/api\/v3\/rate_limit\/?$/.test(path)
  )
    return "seal";
  if (/^\/api\/v3\/search\//.test(path) || path === "/api/graphql")
    return kind === "mod" ? "refused" : "seal";
  if (method !== "GET" && method !== "HEAD") return "refused";
  return /^\/api\/v3\/(users|orgs)\//.test(path) ? "stranger" : "refused";
}

export type { WorkClaims };
export { authenticateJob, chargeJobAfter, jobReach };
