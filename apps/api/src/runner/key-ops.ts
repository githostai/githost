// What the engine asks about the saved keys of an agent whose container it runs, on its `key` claim for
// that agent, with aud [api, repo]:
//
//   GET /api/runner/keys?repo=<id>   as a CI job's container starts: which of that repository's keys the
//     agent may use now, each for a stand-in → the repository's keys object (1): Keys.HeldAnswer. Never a
//     value, and never leave to use one: each use is asked again.
//   GET /api/runner/keys   as an agent's session starts, in a container tied to no repository: the same,
//     across the repositories where it was given a key → the directory for its home (1), its home for where
//     (1), and the first SESSION_REPOS of those repositories' keys objects (1 each). At most MAX_HELD keys;
//     `more` past either bound.
//   POST /api/runner/keys/use   Keys.UseBody, before any request that would carry a key: those of
//     a container's that wait together, at most 32 → for an agent's, its own account, whether it may use its
//     keys now (1), then the keys object of the repository their keys are of (1), on the same claim:
//     Keys.UseAnswer, one for each. A stop is in the agent's account before anyone else hears of it, so it
//     holds from the agent's next request; an account that can't be asked is a 503, never a yes. A CI job's container asks on the engine's `job-key`
//     claim instead, with the job's id in the body (Keys.JobUseBody); the keys object judges by the job's row.
//     A repository's mirror asks on its `mirror-key` claim, with `mirror: <its repository id>` (Keys.MirrorUseBody); the keys
//     object answers only for its own keys given to the mirror.
//
// The engine has no binding to repo, so it asks here as its Containers do. api opens the claim only to
// refuse a stranger before any call; the keys object opens it again and decides.
import { ownersOfAgents, type Reads } from "@githost/directory/read";
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import * as StopClient from "@githost/auth/stop-client";
import { HttpError } from "@githost/lib/http-error";
import * as KeyPlace from "@githost/lib/key-place";
import type * as Keys from "@githost/repo/keys";
import * as KeysClient from "@githost/repo/keys-client";
import * as TenantClient from "@githost/repo/tenant";
import { serviceClaim } from "../claims/service-claims.ts";
import type { Bindings } from "../cloudflare.ts";
import { SESSION_REPOS } from "../routes.ts";
/** Most keys an agent is told of as it starts (Keys.MAX_HELD). */
const MAX_HELD = 32;

/** A question's most bytes: each request's path and where its headers had the stand-in. */
const MAX_QUESTION = 256 * 1024;

async function questionOf(request: Request): Promise<Keys.UseBody> {
  const text = await request.text();
  if (text.length > MAX_QUESTION)
    throw new HttpError({
      status: 413,
      type: "too-large",
      message: "A question about keys is at most 256 KiB",
    });
  try {
    // Only each `key` is read here: the keys object checks the whole.
    return JSON.parse(text) as Keys.UseBody;
  } catch {
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "The body is not JSON",
    });
  }
}

interface KeyCall {
  readonly env: Bindings;
  /** The request's one Reads of the directory, made where it starts (@githost/directory/read). */
  readonly directory: Reads;
  readonly request: Request;
}

interface EngineClaim {
  /** The claim's own text, to pass on. */
  readonly token: string;
  /** The agent it's for. */
  readonly agentId: number;
}

/** The caller is the engine, for an agent. Nobody else gets past. */
async function engineClaim({ env, request }: KeyCall): Promise<EngineClaim> {
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(request, { keys, self: "api" });
  requireService(opened, { iss: ["engine"], purpose: "key" });
  const claims = opened?.claims;
  if (claims?.kind !== "service" || claims.acting.kind !== "for")
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "The engine asks for an agent",
    });
  return {
    token: (request.headers.get("authorization") ?? "").slice("Bearer ".length),
    agentId: claims.acting.id,
  };
}

const answered = (answer: Keys.HeldAnswer | Keys.UseAnswer): Response =>
  new Response(JSON.stringify(answer), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });

/**
 * An agent's keys across the repositories that gave it one, as its home keeps them: never too few
 * repositories there, and each one's object says what it still has. Each object's answer is as it is
 * for ?repo=: none from one the agent may not use now.
 */
async function sessionKeys(
  { env, directory }: KeyCall,
  { token, agentId }: EngineClaim,
): Promise<Keys.HeldAnswer> {
  const homeId = (await ownersOfAgents(directory, [agentId])).get(agentId);
  if (homeId === undefined) return { keys: [], more: false, left: [] };
  const where = await TenantClient.agentKeys(
    {
      TenantDomain: env.TenantDomain,
      token: await serviceClaim(
        env.SERVICE_KEYS,
        {
          callee: "repo",
          purpose: "reach",
          acting: { kind: "for", id: agentId },
          rid: crypto.randomUUID(),
        },
        Date.now(),
      ),
    },
    { tenantId: homeId },
    agentId,
  );
  const asked = where.repoIds.slice(0, SESSION_REPOS);
  const held = await Promise.all(
    asked.map((repoId) =>
      KeysClient.held({ KeysDomain: env.KeysDomain, token }, { repoId }),
    ),
  );
  const keys = held.flatMap((h) => h.keys);
  return {
    keys: keys.slice(0, MAX_HELD),
    more:
      where.more ||
      where.repoIds.length > asked.length ||
      held.some((h) => h.more) ||
      keys.length > MAX_HELD,
    left: [],
  };
}

async function getKeys(call: KeyCall): Promise<Response> {
  const claim = await engineClaim(call);
  const { token } = claim;
  const repo = new URL(call.request.url).searchParams.get("repo");
  if (repo === null) return answered(await sessionKeys(call, claim));
  const repoId = /^[1-9]\d*$/.test(repo) ? Number(repo) : NaN;
  if (!Number.isSafeInteger(repoId))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "repo must be a repository's id",
    });
  return answered(
    await KeysClient.held(
      { KeysDomain: call.env.KeysDomain, token },
      { repoId },
    ),
  );
}

/** The engine, for an agent's container (`key`), a CI job's (`job-key`) or a mirror's (`mirror-key`); the claim's own text. */
async function useClaim({ env, request }: KeyCall): Promise<{
  readonly token: string;
  readonly agentId: number | undefined;
}> {
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(request, { keys, self: "api" });
  const asked =
    opened?.claims.kind === "service" ? opened.claims.purpose : undefined;
  const purpose = asked === "job-key" || asked === "mirror-key" ? asked : "key";
  requireService(opened, { iss: ["engine"], purpose });
  const token = (request.headers.get("authorization") ?? "").slice(
    "Bearer ".length,
  );
  if (purpose !== "key") return { token, agentId: undefined };
  const acting =
    opened?.claims.kind === "service" ? opened.claims.acting : undefined;
  // A `key` claim is always for an agent, whose account is asked: one that names none is refused here.
  if (acting?.kind !== "for")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "A key claim names the agent it's for",
    });
  return { token, agentId: acting.id };
}

/** What each of an agent's uses is refused with when its own account says it may use none now. */
const CUT: Readonly<Record<"agent" | "stopped", string>> = {
  agent: "this agent was cut off, or has been retired",
  stopped: "this agent is stopped, and can use it again once it's started",
};

/** Why an agent may use no key now, or its owner, whose Tenant is its home (undefined: its account didn't say). */
type Standing =
  | { readonly cut: string }
  | { readonly cut: undefined; readonly homeId: number | undefined };

/** Whether agent `agentId` may use its keys now, as its own account has it. One call. */
async function standingOf(
  { env }: KeyCall,
  token: string,
  agentId: number,
): Promise<Standing> {
  try {
    const stands = await StopClient.keyStanding(
      { AccountDomain: env.AccountDomain, token },
      { accountId: agentId },
    );
    return stands.may
      ? { cut: undefined, homeId: stands.homeId }
      : { cut: CUT[stands.why] };
  } catch (error) {
    if (error instanceof HttpError && error.status === 404)
      return { cut: CUT.agent };
    console.error("keys/use: agent " + String(agentId) + "'s standing", error);
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message: "Couldn't check this agent just now. Try again shortly",
    });
  }
}

async function postKeyUse(call: KeyCall): Promise<Response> {
  const { token, agentId } = await useClaim(call);
  const { env, request } = call;
  const question = await questionOf(request);
  const uses: unknown = Reflect.get(Object(question), "uses");
  // One call is one repository's or account's, so one object's. Each use in it is judged by itself there.
  const scopes = new Set(
    (Array.isArray(uses) ? uses : []).map((use: unknown) => {
      const key: unknown = Reflect.get(Object(use), "key");
      return typeof key === "string"
        ? KeyPlace.parseKeyId(key)?.scope
        : undefined;
    }),
  );
  const [scope] = scopes;
  if (scopes.size !== 1 || scope === undefined || !/^[ra]\d+$/.test(scope))
    throw new HttpError({
      status: 400,
      type: "contract",
      message:
        "uses must each name a key, all of one repository's or one account's",
    });
  const stands: Standing =
    agentId === undefined
      ? { cut: undefined, homeId: undefined }
      : await standingOf(call, token, agentId);
  const { cut } = stands;
  if (cut !== undefined)
    return answered({
      answers: (Array.isArray(uses) ? uses : []).map(() => ({
        may: false,
        message: cut,
      })),
    });
  const keys: KeysClient.Access = { KeysDomain: env.KeysDomain, token };
  const id = Number(scope.slice(1));
  if (scope.startsWith("r"))
    return answered(await KeysClient.use(keys, { repoId: id }, question));
  // An account on the version before a deploy: it passes in minutes, and without a home the answer would be a wrong no.
  if (stands.homeId === undefined)
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message: "Couldn't check this agent just now. Try again shortly",
    });
  return answered(
    await KeysClient.use(
      keys,
      { accountId: id },
      // Its owner is its account's word, whatever the question says; where it works is the engine's.
      { ...question, homeId: stands.homeId },
    ),
  );
}

export { getKeys, postKeyUse };
