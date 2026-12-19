// The instance as a signed-out client sees it, at main's paths (the gateway's signin/api.ts
// signInInfo): `GET /api/instance` (also `GET /api/signin`) → `{name, join, providers, claim,
// plans, version}`: what the instance calls itself, who may join (never the domain list), the enabled
// providers, whether the first-administrator claim is still open, and its plans as the public front
// page shows them (null unless the operator configured PLANS), and the commit the instance was deployed
// from (its version's tag, null where no deploy tagged it). docs/api/auth.md has the contract.
//
// No credential is read: it's the same for everyone, so it's asked on a stranger's claim, as the
// web's sign-in pages ask it. It's charged to the client address (AnonLimiter), as main limited it,
// failing closed. Subrequests: the limiter (1), auth's GET /service/signin/info (1).
//
// `GET /api/instance/backup` → `{at}`: when the newest backup that read back whole was made, epoch ms, or
// null when none has. It's public so that a watch outside the instance, which holds no credential, can tell
// when backups have stopped (docs/selfhost/watch.md). Subrequests: the limiter (1), the engine (1).
import { getSignInInfo } from "@githost/auth/service-client";
import type { JoinMode, PublicPlan } from "@githost/auth/service";
import { codeVersionOf } from "@githost/lib/code-version";
import {
  NEWEST_BACKUP_PURPOSE,
  type NewestBackup,
} from "@githost/lib/backup-run";
import { fetchDomain, formatAuthorization } from "@githost/lib/domain-fetch";
import { HttpError, fromHttpErrorResponse } from "@githost/lib/http-error";
import { ANON_PERIOD_S, chargeAddress } from "@githost/lib/shed";
import { serviceClaim } from "../claims/service-claims.ts";
import type { Bindings } from "../cloudflare.ts";

/** What a client reads of the instance: main's /api/instance. */
interface InstanceInfo {
  readonly name: string;
  readonly join: JoinMode;
  readonly providers: readonly { readonly id: string; readonly name: string }[];
  readonly claim: boolean;
  readonly plans: readonly PublicPlan[] | null;
  /** The commit this instance was deployed from, or null where no deploy tagged its version. */
  readonly version: string | null;
}

/** Charges the request to its client address, as every read here is: 429 past the limit. */
async function charge(env: Bindings, request: Request): Promise<void> {
  if (
    !(await chargeAddress(
      env.AnonLimiter,
      request.headers.get("cf-connecting-ip"),
    ))
  )
    throw new HttpError({
      status: 429,
      type: "rate-limited",
      message: "API rate limit exceeded",
      retryAfter: ANON_PERIOD_S,
    });
}

const ridOf = (request: Request): string =>
  request.headers.get("cf-ray") ?? crypto.randomUUID();

/** @route GET /api/instance, GET /api/signin */
async function getInstance(env: Bindings, request: Request): Promise<Response> {
  await charge(env, request);
  const now = Date.now();
  const token = await serviceClaim(
    env.SERVICE_KEYS,
    {
      callee: "auth",
      purpose: "sign-in",
      acting: { kind: "anonymous" },
      rid: ridOf(request),
    },
    now,
  );
  const info = await getSignInInfo({ AuthService: env.AuthService, token });
  const answer: InstanceInfo = {
    name: info.name,
    join: info.join,
    providers: info.providers,
    claim: info.claimOpen,
    plans: info.plans,
    version: codeVersionOf(env.VERSION, env.GITHOST_COMMIT).tag,
  };
  return new Response(JSON.stringify(answer), {
    headers: { "Content-Type": "application/json" },
  });
}

/** @route GET /api/instance/backup */
async function getNewestBackup(
  env: Bindings,
  request: Request,
): Promise<Response> {
  await charge(env, request);
  const token = await serviceClaim(
    env.SERVICE_KEYS,
    {
      callee: "engine",
      purpose: NEWEST_BACKUP_PURPOSE,
      acting: { kind: "anonymous" },
      rid: ridOf(request),
    },
    Date.now(),
  );
  const res = await fetchDomain(
    env.EngineService,
    "https://engine.local/backup/newest",
    { headers: formatAuthorization(token) },
  );
  if (!res.ok) throw await fromHttpErrorResponse(res);
  const { at } = await res.json<NewestBackup>();
  return Response.json({ at } satisfies NewestBackup, {
    headers: { "cache-control": "no-store" },
  });
}

export { getInstance, getNewestBackup };
