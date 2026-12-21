// The shed in front of the Durable Objects, at the front that serves the
// request: api, mcp and git, at most once per request, each limit counted on its key's own object
// (limits.ts). A request with no credential is charged to its address on AnonLimiter (git's on
// GitLimiter and GitStartLimiter), before auth is asked. A credential that hasn't verified (no
// cached seal: a new token, a fresh random one each time) is charged to the address on
// VerifyLimiter, apart from anonymous requests: git probes anonymously before every credentialed
// command, and those probes mustn't spend what lets the address's credentials be checked, and its
// limit fits a fleet of agents behind one address. So random credentials never escape shedding and
// never cost auth a verify once the address is over. A credential with a cached seal isn't shed
// here: auth charges its account exactly on every request. CredentialLimiter keeps what has nothing
// exact behind it: a CI job's seal at git, and the instance's backup and restore calls.
import { addressKey } from "./client-ip.ts";
import { LIMITS, type Limiter } from "./limits.ts";

/** A limit as the shed calls it: each key's own object (limits.ts limitOn). */
export type { Limiter };

/** The limits' periods, seconds (limits.ts): a refusal's Retry-After. */
export const ANON_PERIOD_S = LIMITS.AnonLimiter.periodMs / 1000;
export const CREDENTIAL_PERIOD_S = LIMITS.CredentialLimiter.periodMs / 1000;
/** VerifyLimiter's period: credentials checked from one address. */
export const VERIFY_PERIOD_S = LIMITS.VerifyLimiter.periodMs / 1000;
/** Signed-out reads of Agents pages a minute from one address (NowLimiter's limit). */
export const NOW_LIMIT = LIMITS.NowLimiter.limit;
export const GIT_PERIOD_S = LIMITS.GitLimiter.periodMs / 1000;
/** Anonymous git's POSTs a period from one address (GitLimiter's limit). */
export const GIT_LIMIT = LIMITS.GitLimiter.limit;
/** Anonymous git's conversations begun (GET info/refs) a period from one address (GitStartLimiter's). */
export const GIT_STARTS = LIMITS.GitStartLimiter.limit;

/**
 * Charge `key` once on `limiter`: whether it's still under. Each key is counted on its own object,
 * so one that fails refuses that key alone, and nobody else. One the deploy left out refuses
 * everything: a missing limiter would otherwise serve strangers without limit, and nothing would
 * say so.
 */
async function charge(
  limiter: Limiter | undefined,
  key: string,
): Promise<boolean> {
  if (limiter === undefined) return false;
  try {
    return (await limiter.limit({ key })).success;
  } catch {
    return false;
  }
}

/** Charge the request's address: a request whose credential hasn't verified. */
export async function chargeAddress(
  limiter: Limiter | undefined,
  ip: string | null,
): Promise<boolean> {
  return await charge(limiter, addressKey(ip));
}

/**
 * Charge the address for checking a credential that hasn't verified, on VerifyLimiter: a binding of its
 * own, apart from AnonLimiter's 60 a minute, so many agents behind one address (a CI box, a NAT) can
 * all verify while their anonymous probes are shed, and random credentials are still shed per address.
 */
export async function chargeVerify(
  limiter: Limiter | undefined,
  ip: string | null,
): Promise<boolean> {
  return await charge(limiter, "verify:" + addressKey(ip));
}

/** Charge the address for a signed-out read of an Agents page (NowLimiter), apart from its other requests. */
export async function chargeNow(
  limiter: Limiter | undefined,
  ip: string | null,
): Promise<boolean> {
  return await charge(limiter, "now:" + addressKey(ip));
}

/**
 * Charge anonymous git's own bucket for the address (GitLimiter): far looser than the API's, and
 * apart from it, so clones and CI fetches never spend the address's API calls or page views.
 */
export async function chargeGit(
  limiter: Limiter | undefined,
  ip: string | null,
): Promise<boolean> {
  return await charge(limiter, "git:" + addressKey(ip));
}

/**
 * Charge anonymous git's conversations begun for the address (GitStartLimiter): each GET
 * info/refs, tighter than chargeGit by the POSTs a conversation makes, so an ordinary client is
 * refused here, where git prints the refusal's words, and not on a POST, where it doesn't.
 */
export async function chargeGitStart(
  limiter: Limiter | undefined,
  ip: string | null,
): Promise<boolean> {
  return await charge(limiter, "git:" + addressKey(ip));
}

/** Charge a verified credential's own bucket, keyed by its seal-cache key (its sha256). */
export async function chargeCredential(
  limiter: Limiter | undefined,
  sealKey: string,
): Promise<boolean> {
  return await charge(limiter, "cred:" + sealKey);
}

/**
 * The longest credential auth reads: a token is far shorter, so a longer one can't be valid. The
 * fronts refuse it as any bad credential, without asking auth; auth refuses it as malformed.
 */
export const MAX_CREDENTIAL_LENGTH = 256;
