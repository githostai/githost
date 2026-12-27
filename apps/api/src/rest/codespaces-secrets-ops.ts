// GitHub's Codespaces secrets over REST (the wiki's Secrets-variables-and-the-instance): a person's at
// `/api/v3/user/codespaces/secrets`, an organization's at `/api/v3/orgs/:org/codespaces/secrets`, a
// repository's at `/api/v3/repos/:owner/:repo/codespaces/secrets`. `gh secret set --app codespaces` works
// unchanged: a value comes sealed to the level's public-key, and is never answered.
//
// Who may is decided where the secrets' owner is: auth for an account's (POST /codespaces/claim, which also
// signs the claim the account's keys object takes), Repo for a repository's. githost's additions:
// - `held_back` (the wiki's How-an-agent-uses-a-key-it-never-sees): null, or `{hosts, headers?, calls?}` (lib's KeyPlace, snake_case). A held-back
//   secret never enters a machine: the machine sees a stand-in, and the egress puts the value in only toward
//   those hosts. `headers` absent: the model login's own header, else `authorization` as a bearer token; `calls`
//   absent: any call there.
// - at a person's own account, `agents` (`all` or `selected`) and `selected_agent_ids`, beside GitHub's
//   repositories, and `…/:name/agents` as `…/:name/repositories` (access.md §5, "which of my agents").
//
// Subrequests, past the caller's (CALLER_CALLS): an account's level, an org's id (1), auth's decision (1),
// the keys object (1), and to answer or check repositories by id, the directory (1); a repository's, the
// directory's row (1) and the Repo (1).
import * as CodespacesAuth from "@githost/auth/codespaces-client";
import {
  isAgentId,
  namedByIds,
  repoByName,
  reposByIds,
  type DirectoryRepo,
} from "@githost/directory/read";
import { iso } from "@githost/github-shapes/time";
import { paging, linkHeader, PagingError } from "@githost/github-shapes/paging";
import { HttpError } from "@githost/lib/http-error";
import * as CiClient from "@githost/repo/ci-client";
import type * as Codespaces from "@githost/repo/codespaces";
import * as CodespacesClient from "@githost/repo/codespaces-client";
import * as CodespacesRepo from "@githost/repo/codespaces-repo-client";
import { signedIn } from "@githost/rest/names";
import {
  checkSelections,
  heldBackPlace,
  type ReadableIds,
  type SecretOwner,
} from "@githost/rest/secrets";
import { json } from "./rest-http.ts";
import { WRITE_METER, bodyOf, depsOf, type RestCall } from "./rest-ops.ts";
import { readableOf } from "./limits.ts";
import { resolve, type Owner } from "./runners-ops.ts";

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};
const notAllowed = (): never => {
  throw new HttpError({
    status: 405,
    type: "method-not-allowed",
    message: "Method Not Allowed",
  });
};
const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};
const noContent = (): Response => new Response(null, { status: 204 });

function pageOf(call: RestCall): { page: number; perPage: number } {
  try {
    return paging(call.url);
  } catch (e) {
    if (e instanceof PagingError) invalid(e.message);
    throw e;
  }
}

/** A page's answer with GitHub's Link header. */
function paged(
  call: RestCall,
  p: { page: number; perPage: number },
  total: number,
  body: unknown,
): Response {
  const link = linkHeader(call.url, new URL(call.url).origin, p, false, total);
  return json(body, 200, link === undefined ? {} : { Link: link });
}

/**
 * A page of the repositories selected, as GitHub answers them: named only where the caller reads it now,
 * since they may have lost it since they chose it. The total still counts every one chosen. A page is at
 * most 100, as one read takes: the directory's rows (1) and the read (1), side by side, none for none.
 */
async function repositoriesPage(
  call: RestCall,
  readable: ReadableIds,
  p: { page: number; perPage: number },
  r: Codespaces.Selected,
): Promise<Response> {
  const [named, readableNow] =
    r.repoIds.length === 0
      ? [new Map<number, DirectoryRepo>(), undefined]
      : await Promise.all([
          reposByIds(call.directory, r.repoIds),
          readable(r.repoIds),
        ]);
  const read = new Set(readableNow?.found.map((f) => f.repo.repoId));
  const repos = [...named.values()].filter((x) => read.has(x.id));
  const origin = new URL(call.url).origin;
  return paged(call, p, r.totalCount, {
    total_count: r.totalCount,
    repositories: repos.map((x) => ({
      id: x.id,
      name: x.name,
      full_name: x.owner + "/" + x.name,
      owner: { login: x.owner, id: x.ownerId, type: x.ownerType },
      html_url: origin + "/" + x.owner + "/" + x.name,
      url: origin + "/api/v3/repos/" + x.owner + "/" + x.name,
    })),
  });
}

/** GitHub's shape of a secret at an account's level, and githost's `held_back` (and, a person's, `agents`). */
function accountShape(
  call: RestCall,
  base: string,
  s: Codespaces.SecretVal,
  personal: boolean,
) {
  const origin = new URL(call.url).origin;
  return {
    name: s.name,
    created_at: iso(s.createdAt),
    updated_at: iso(s.updatedAt),
    visibility: s.visibility,
    selected_repositories_url: origin + base + "/" + s.name + "/repositories",
    ...(personal
      ? {
          agents: s.agents,
          selected_agents_url: origin + base + "/" + s.name + "/agents",
        }
      : {}),
    held_back: s.place,
  };
}

/** A repository's: GitHub's names and dates, and githost's `held_back`. */
const repoShape = (s: Codespaces.SecretVal) => ({
  name: s.name,
  created_at: iso(s.createdAt),
  updated_at: iso(s.updatedAt),
  held_back: s.place,
});

/**
 * A PUT's `held_back` as the store takes a place: absent, kept; null, cleared;
 * `{hosts}` filled out with the name's default headers and any call. The store checks the whole (lib's readPlace).
 */
function placeIn(
  body: Record<string, unknown>,
  name: string,
): { place?: unknown } {
  const raw = body["held_back"];
  if (raw === undefined) return {};
  if (raw === null) return { place: null };
  if (typeof raw !== "object" || Array.isArray(raw))
    return invalid("held_back is null, or {hosts, headers?, calls?}");
  const r = raw as Record<string, unknown>;
  return {
    place: heldBackPlace(name, {
      hosts: r["hosts"],
      headers: r["headers"],
      calls: r["calls"],
    }),
  };
}

/** `selected_agent_ids`: numbers, or numbers written as strings, each an agent's id. */
function agentIdsOf(raw: unknown): number[] {
  if (!Array.isArray(raw))
    return invalid("selected_agent_ids must be an array");
  const ids: unknown[] = (raw as unknown[]).map((v) =>
    typeof v === "string" ? Number(v) : v,
  );
  if (!ids.every((v) => isId(v) && isAgentId(v)))
    return invalid("selected_agent_ids must be agents' ids");
  return ids as number[];
}

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** `selected_repository_ids` as GitHub takes them: numbers, or numbers written as strings (its own examples). */
function idsOf(raw: unknown): number[] {
  if (!Array.isArray(raw))
    return invalid("selected_repository_ids must be an array");
  const ids: unknown[] = (raw as unknown[]).map((v) =>
    typeof v === "string" ? Number(v) : v,
  );
  if (!ids.every(isId))
    return invalid("selected_repository_ids must be repository ids");
  return ids;
}

/** A PUT's value as GitHub sends it; absent when it changes only the rest. */
function valueIn(
  body: Record<string, unknown>,
): Codespaces.ValueIn | undefined {
  const encrypted = body["encrypted_value"];
  const keyId = body["key_id"];
  if (encrypted !== undefined) {
    if (typeof encrypted !== "string" || typeof keyId !== "string")
      return invalid("encrypted_value and key_id must be strings");
    return { encrypted, keyId };
  }
  // GitHub's PUT only: a value in clear is refused (the wiki's How-an-agent-uses-a-key-it-never-sees).
  if (body["value"] !== undefined)
    return invalid(
      "send encrypted_value and key_id: the value sealed to codespaces/secrets/public-key, as gh secret set does",
    );
  return undefined;
}

const VISIBILITIES = ["all", "private", "selected"] as const;

/**
 * @route GET /api/v3/user/codespaces/secrets
 * @route GET /api/v3/user/codespaces/secrets/public-key
 * @route GET|PUT|DELETE /api/v3/user/codespaces/secrets/:secret_name
 * @route GET|PUT /api/v3/user/codespaces/secrets/:secret_name/repositories
 * @route PUT|DELETE /api/v3/user/codespaces/secrets/:secret_name/repositories/:repository_id
 * @route (the same under /api/v3/orgs/:org/codespaces/secrets)
 * @route (the same under /api/v3/orgs/:org/actions/secrets: an organization's Actions secrets, which its
 *   repositories' jobs get, kept by the same rules in the organization's own object for them)
 */
async function accountRoute(
  call: RestCall,
  owner: Owner,
  rest: readonly string[],
  kind: "codespaces" | "actions" = "codespaces",
): Promise<Response> {
  // GitHub has no Actions secrets at a person's level.
  if (kind === "actions" && owner.kind === "user") return notFound();
  const { method } = call.request;
  const [name, sub, repoIdText, ...more] = rest;
  if (
    more.length > 0 ||
    (sub !== undefined && sub !== "repositories" && sub !== "agents") ||
    (sub === "agents" && owner.kind !== "user")
  )
    return notFound();
  if (name === "public-key" && sub === undefined && method !== "GET")
    return notAllowed();
  const write = method !== "GET";
  const o = await resolve(call, owner, write);
  const readable: ReadableIds = async (ids) =>
    await readableOf(call, o.caller, { names: [], ids });
  const secretName =
    name === undefined || name === "public-key"
      ? undefined
      : name.toUpperCase();
  // auth decides, and signs the one claim this account's keys object takes.
  const claimed = await CodespacesAuth.claim(
    { AccountDomain: call.env.AccountDomain, token: o.seal },
    { accountId: o.accountId },
    {
      // What a refusal names: which secrets, and who can change them.
      for: kind,
      write,
      // Every write that names a secret names it to auth, its selection's included: which machines get a
      // subscriber's credential is as much the site administrator's call as its value.
      ...(write && secretName !== undefined ? { name: secretName } : {}),
    },
  );
  const keys = { KeysDomain: call.env.KeysDomain, token: claimed.token };
  const by: Codespaces.Write = { actor: claimed.actor, home: null };
  const scope: Codespaces.Scope =
    kind === "actions"
      ? { kind: "account", accountId: o.accountId, actions: true }
      : { kind: "account", accountId: o.accountId };
  const base =
    owner.kind === "user"
      ? "/api/v3/user/codespaces/secrets"
      : "/api/v3/orgs/" + o.login + "/" + kind + "/secrets";
  if (name === undefined) {
    if (method !== "GET") return notAllowed();
    const p = pageOf(call);
    const r = await CodespacesClient.list(
      keys,
      scope,
      p.perPage,
      (p.page - 1) * p.perPage,
    );
    return paged(call, p, r.totalCount, {
      total_count: r.totalCount,
      secrets: r.secrets.map((s) =>
        accountShape(call, base, s, owner.kind === "user"),
      ),
    });
  }
  if (name === "public-key") {
    const k = await CodespacesClient.publicKey(keys, scope);
    return json({ key_id: k.keyId, key: k.key });
  }
  const n = secretName ?? notFound();
  if (sub === undefined) {
    if (method === "GET")
      return json(
        accountShape(
          call,
          base,
          await CodespacesClient.get(keys, scope, n),
          owner.kind === "user",
        ),
      );
    if (method === "DELETE") {
      await CodespacesClient.remove(keys, scope, n, by);
      return noContent();
    }
    if (method !== "PUT") return notAllowed();
    const body = await bodyOf(call.request);
    const value = valueIn(body);
    const visibility = body["visibility"];
    if (
      visibility !== undefined &&
      !VISIBILITIES.includes(visibility as (typeof VISIBILITIES)[number])
    )
      invalid("visibility must be all, private or selected");
    if (owner.kind === "user" && visibility !== undefined)
      invalid("a user's secret takes selected_repository_ids, not visibility");
    const selected =
      body["selected_repository_ids"] === undefined
        ? undefined
        : idsOf(body["selected_repository_ids"]);
    const agents = body["agents"];
    if (agents !== undefined && agents !== "all" && agents !== "selected")
      invalid("agents must be all or selected");
    if (
      owner.kind !== "user" &&
      (agents !== undefined || body["selected_agent_ids"] !== undefined)
    )
      invalid(
        "an organization's secret follows repository roles: agents and selected_agent_ids are a person's own",
      );
    const selectedAgents =
      body["selected_agent_ids"] === undefined
        ? undefined
        : agentIdsOf(body["selected_agent_ids"]);
    // One directory batch for both selections, so a PUT stays at its three calls.
    await checkSelections(
      call.directory,
      readable,
      o,
      selected ?? [],
      selectedAgents ?? [],
    );
    const held = placeIn(body, n);
    const done = await CodespacesClient.put(
      keys,
      scope,
      n,
      {
        ...(value === undefined ? {} : { value }),
        // A user's secret applies only where it's selected, as on GitHub: none selected, no machine has it.
        ...(owner.kind === "user"
          ? { visibility: "selected" as const }
          : visibility === undefined
            ? {}
            : { visibility: visibility as Codespaces.Visibility }),
        ...(selected === undefined ? {} : { selected }),
        ...(agents === undefined
          ? {}
          : { agents: agents as Codespaces.Agents }),
        ...(selectedAgents === undefined ? {} : { selectedAgents }),
        ...("place" in held
          ? { place: held.place as Codespaces.SecretVal["place"] }
          : {}),
      },
      by,
    );
    return done.created ? json({}, 201) : noContent();
  }
  if (sub === "agents")
    return await agentsRoute(call, o, readable, keys, scope, by, n, repoIdText);
  if (repoIdText === undefined) {
    if (method === "GET") {
      const p = pageOf(call);
      const r = await CodespacesClient.selected(
        keys,
        scope,
        n,
        p.perPage,
        (p.page - 1) * p.perPage,
      );
      return await repositoriesPage(call, readable, p, r);
    }
    if (method !== "PUT") return notAllowed();
    const body = await bodyOf(call.request);
    const ids = idsOf(body["selected_repository_ids"]);
    await checkSelections(call.directory, readable, o, ids, []);
    await CodespacesClient.setSelected(keys, scope, n, ids, by);
    return noContent();
  }
  const repoId = Number(repoIdText);
  if (!isId(repoId)) return notFound();
  if (method === "PUT") {
    await checkSelections(call.directory, readable, o, [repoId], []);
    await CodespacesClient.addSelected(keys, scope, n, repoId, by);
    return noContent();
  }
  if (method === "DELETE") {
    await CodespacesClient.removeSelected(keys, scope, n, repoId, by);
    return noContent();
  }
  return notAllowed();
}

/**
 * @route GET|PUT /api/v3/user/codespaces/secrets/:secret_name/agents
 * @route PUT|DELETE /api/v3/user/codespaces/secrets/:secret_name/agents/:agent_id
 *
 * Which of a person's agents use their secret, as GitHub's selected repositories: a page with each agent's
 * id and login, the whole list set, or one added or removed. Subrequests: the keys object (1), and the
 * directory to name or check agents (1).
 */
async function agentsRoute(
  call: RestCall,
  o: SecretOwner,
  readable: ReadableIds,
  keys: CodespacesClient.Access,
  scope: Codespaces.Scope,
  by: Codespaces.Write,
  n: string,
  agentIdText: string | undefined,
): Promise<Response> {
  const { method } = call.request;
  if (agentIdText === undefined) {
    if (method === "GET") {
      const p = pageOf(call);
      const r = await CodespacesClient.selectedAgents(
        keys,
        scope,
        n,
        p.perPage,
        (p.page - 1) * p.perPage,
      );
      const named = await namedByIds(call.directory, r.agentIds);
      return paged(call, p, r.totalCount, {
        total_count: r.totalCount,
        agents: r.agentIds.flatMap((id) => {
          const a = named.agents.get(id);
          return a === undefined ? [] : [{ id, login: a.login }];
        }),
      });
    }
    if (method !== "PUT") return notAllowed();
    const body = await bodyOf(call.request);
    const ids = agentIdsOf(body["selected_agent_ids"]);
    await checkSelections(call.directory, readable, o, [], ids);
    await CodespacesClient.setSelectedAgents(keys, scope, n, ids, by);
    return noContent();
  }
  const agentId = Number(agentIdText);
  if (!isId(agentId) || !isAgentId(agentId)) return notFound();
  if (method === "PUT") {
    await checkSelections(call.directory, readable, o, [], [agentId]);
    await CodespacesClient.addSelectedAgent(keys, scope, n, agentId, by);
    return noContent();
  }
  if (method === "DELETE") {
    await CodespacesClient.removeSelectedAgent(keys, scope, n, agentId, by);
    return noContent();
  }
  return notAllowed();
}

/**
 * @route GET /api/v3/repos/:owner/:repo/actions/organization-secrets
 * @route GET /api/v3/repos/:owner/:repo/codespaces/organization-secrets
 *
 * Its organization's secrets that reach it, for whoever may list its own: GitHub's {total_count, secrets}, names and
 * dates. GitHub has the Actions one. The Codespaces one is githost's, in the same shape, since they're what an
 * agent's machine gets. One of the repository's own of the same name takes its place, on either list as on GitHub's.
 */
async function reachingRoute(
  call: RestCall,
  owner: string,
  repo: string,
  kind: "codespaces" | "actions",
): Promise<Response> {
  if (call.request.method !== "GET") return notAllowed();
  const deps = await depsOf(call, WRITE_METER);
  signedIn(deps);
  const p = pageOf(call);
  const id = (await repoByName(deps.directory, owner, repo))?.id ?? notFound();
  const list =
    kind === "actions" ? CiClient.listOrgSecrets : CodespacesRepo.listOrg;
  const r = await list(deps.collab, id, p.perPage, (p.page - 1) * p.perPage);
  return paged(call, p, r.totalCount, {
    total_count: r.totalCount,
    secrets: r.secrets.map((s) => ({
      name: s.name,
      created_at: iso(s.createdAt),
      updated_at: iso(s.updatedAt),
    })),
  });
}

/**
 * @route GET /api/v3/repos/:owner/:repo/codespaces/secrets
 * @route GET /api/v3/repos/:owner/:repo/codespaces/secrets/public-key
 * @route GET|PUT|DELETE /api/v3/repos/:owner/:repo/codespaces/secrets/:secret_name
 */
async function repoRoute(
  call: RestCall,
  owner: string,
  repo: string,
  rest: readonly string[],
): Promise<Response> {
  const { method } = call.request;
  const [name, ...more] = rest;
  if (more.length > 0) return notFound();
  const deps = await depsOf(call, WRITE_METER);
  signedIn(deps);
  // Before the name is looked up, as every other route reads it (rest/silent-http.ts unlessSilent).
  const body = method === "PUT" ? await bodyOf(call.request) : {};
  const id = (await repoByName(deps.directory, owner, repo))?.id ?? notFound();
  if (name === undefined) {
    if (method !== "GET") return notAllowed();
    const p = pageOf(call);
    const r = await CodespacesRepo.list(
      deps.collab,
      id,
      p.perPage,
      (p.page - 1) * p.perPage,
    );
    return paged(call, p, r.totalCount, {
      total_count: r.totalCount,
      secrets: r.secrets.map(repoShape),
    });
  }
  if (name === "public-key") {
    if (method !== "GET") return notAllowed();
    const k = await CodespacesRepo.publicKey(deps.collab, id);
    return json({ key_id: k.keyId, key: k.key });
  }
  if (method === "GET")
    return json(repoShape(await CodespacesRepo.get(deps.collab, id, name)));
  if (method === "DELETE") {
    await CodespacesRepo.remove(deps.collab, id, name);
    return noContent();
  }
  if (method !== "PUT") return notAllowed();
  const done = await CodespacesRepo.put(deps.collab, id, name, {
    ...(typeof body["encrypted_value"] === "string"
      ? { encrypted_value: body["encrypted_value"] }
      : {}),
    ...(typeof body["key_id"] === "string" ? { key_id: body["key_id"] } : {}),
    // Passed on so the Repo front refuses it in GitHub's words (codespaces-repo-http.ts valueOf).
    ...(typeof body["value"] === "string" ? { value: body["value"] } : {}),
    // `where` is what Repo's front reads: the same place, filled out as an account's (placeIn).
    ...(() => {
      const held = placeIn(body, name.toUpperCase());
      return "place" in held ? { where: held.place } : {};
    })(),
  });
  return done.created ? json({}, 201) : noContent();
}

export {
  VISIBILITIES,
  accountRoute,
  idsOf,
  isId,
  pageOf,
  paged,
  reachingRoute,
  repoRoute,
  repositoriesPage,
};
