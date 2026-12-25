// Repo's `/codespaces`: who may manage this repository's Codespaces secrets, then the call passed on to its
// keys object (`r<repoId>`, codespaces-http.ts) on Repo's own `codespaces` claim. Reading one's name and
// dates takes secrets:write. Setting or deleting one takes an administrator, as GitHub's does
// (codespaces-secrets:admin), and a person (keys-http.ts requirePerson): a repository's secret
// reaches every agent's machine that works in it, so an agent never sets one, nor a token made without
// signing in.
//
// Names are lib's one rule (secret-names.ts), asked by the keys object as a value is set: the subscription's
// two names are never kept at a repository.
import * as Audit from "@githost/lib/audit";
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf } from "../issues/issues-http.ts";
import { requirePerson } from "../keys/keys-http.ts";
import * as SavedNamesMark from "../saved-names/saved-names-mark.ts";
import * as Can from "../repo/can.ts";
import { can } from "../repo/can.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import { readObject } from "../tenant/tenant-parse.ts";
import type * as Codespaces from "./codespaces.ts";
import * as CodespacesClient from "./codespaces-client.ts";
import * as CodespacesOps from "./codespaces-ops.ts";
import { orgSecretsReaching } from "./codespaces-org.ts";
import { REPO_CODESPACES_ROUTES } from "./codespaces-routes.ts";

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

/**
 * A PUT's value as GitHub sends it, sealed (`encrypted_value`, `key_id`); absent: none. A value in clear is
 * refused, as GitHub refuses it (the wiki's How-an-agent-uses-a-key-it-never-sees).
 */
function valueOf(
  body: Record<string, unknown>,
): Codespaces.ValueIn | undefined {
  const encrypted = body["encrypted_value"];
  const keyId = body["key_id"];
  if (body["value"] !== undefined)
    return invalid(
      "send encrypted_value and key_id: the value sealed to codespaces/secrets/public-key, as gh secret set does",
    );
  if (encrypted === undefined) return undefined;
  if (typeof encrypted !== "string" || typeof keyId !== "string")
    return invalid("encrypted_value and key_id must be strings");
  return { encrypted, keyId };
}

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/**
 * POST /codespaces/may-write, on api's `codespaces-start` claim for an agent, or for a person in a codespace of
 * their own (`ownerId` null, no chain): may it write here as it stands,
 * its chain capping its role (canNow). A refusal (403 or 404) is no; anything else throws, so a
 * start that can't be told gets nothing of this repository's.
 */
async function mayWrite(
  access: Repo.ContextAccess,
  body: Record<string, unknown>,
): Promise<Codespaces.MayWrite> {
  const { claims } = access;
  if (claims?.kind !== "service" || claims.acting.kind !== "for")
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "This route takes a claim for an account",
    });
  const ownerId = body["ownerId"];
  const chain = body["chain"];
  if (
    (ownerId !== null && !isId(ownerId)) ||
    !Array.isArray(chain) ||
    !chain.every(isId)
  )
    throw new HttpError({
      status: 400,
      type: "contract",
      message:
        "ownerId is an account's id, or null for a person, and chain those of the accounts above it",
    });
  try {
    await Can.canNow(
      access,
      { accountId: claims.acting.id, ownerId },
      "contents:write",
      {},
      chain,
    );
    // Read after the answer, which can bring the repository up to date.
    return {
      may: true,
      private: access.context.entity.visibility !== "public",
    };
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 403 || error.status === 404)
    )
      return { may: false };
    throw error;
  }
}

async function routeCodespaces(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(
    REPO_CODESPACES_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  if (route.path === "/codespaces/may-write")
    return json(await mayWrite(access, await readObject(request)));
  const { subject } = await can(
    access,
    route.method === "GET" ? "secrets:write" : "codespaces-secrets:admin",
  );
  if (subject.accountId === null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "A secret is managed by someone with an account",
    });
  const limit = Number(url.searchParams.get("limit") ?? "30");
  const offset = Number(url.searchParams.get("offset") ?? "0");
  if (route.path === "/codespaces/organization-secrets")
    return json(
      await orgSecretsReaching(
        access.context,
        "codespaces",
        subject.accountId,
        limit,
        offset,
      ),
    );
  const { env, entity } = access.context;
  const keys: CodespacesClient.Access = {
    KeysDomain: env.KeysDomain,
    token: await mintRepoSeal(env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "codespaces", for: subject.accountId },
      rid: crypto.randomUUID(),
    }),
  };
  const scope: Codespaces.Scope = { kind: "repository", repoId: entity.repoId };
  const write: Codespaces.Write = {
    actor: Audit.actorOf(openedOf(access)),
    home: { tenantId: entity.tenantId, generation: entity.generation },
  };
  const name = (params["name"] ?? "").toUpperCase();
  switch (route.method + " " + route.path.replace(/\(.*?\)/g, "")) {
    case "GET /codespaces/public-key":
      return json(await CodespacesClient.publicKey(keys, scope));
    case "GET /codespaces/secrets":
      return json(await CodespacesClient.list(keys, scope, limit, offset));
    case "GET /codespaces/secrets/:name":
      return json(await CodespacesClient.get(keys, scope, name));
    case "PUT /codespaces/secrets/:name": {
      requirePerson(access);
      const body = await readObject(request);
      const value = valueOf(body);
      const done = await SavedNamesMark.around(access.context.sql, () =>
        CodespacesClient.put(
          keys,
          scope,
          name,
          {
            ...(value === undefined ? {} : { value }),
            ...(body["where"] === undefined
              ? {}
              : { place: CodespacesOps.placeIn(body["where"]) ?? null }),
          },
          write,
        ),
      );
      return json(done, done.created ? 201 : 200);
    }
    case "DELETE /codespaces/secrets/:name":
      requirePerson(access);
      await SavedNamesMark.around(access.context.sql, () =>
        CodespacesClient.remove(keys, scope, name, write),
      );
      return new Response(null, { status: 204 });
    default:
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
  }
}

export { routeCodespaces };
