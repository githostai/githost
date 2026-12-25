// The keys a person or an organization keeps for their agents (githost#757), by name, for programs: their own Tenant's
// `/account-keys` on the caller's seal. The Tenant decides who may (the person themself, or an owner of the
// organization, on a full credential). People, agents and repositories are said by name, in and out: the directory's.
// A key's value is never answered, nor its box.
//
// And an agent's own two, at its home on its own token: a key it has, passed on to an agent below it, and taken back.
//
// Subrequests: the caller (CALLER_CALLS), the names in the path and the body (1 each: the account, agents,
// repositories), the Tenant (1), and the names in what it answers (1).
import {
  accountByLogin,
  agentsByLogins,
  namedByIdsWithRepos,
  reposByNames,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type * as Keys from "@githost/repo/keys";
import * as ReadsClient from "@githost/repo/reads";
import * as TenantClient from "@githost/repo/tenant";
import type { Deps } from "@githost/rest/deps";
import { signedIn } from "@githost/rest/names";
import * as KeyBodies from "./key-bodies.ts";
import { json } from "./rest-http.ts";
import { WRITE_METER, bodyOf, depsOf, type RestCall } from "./rest-ops.ts";

/** Most names of one kind in a save's body: a key's most agents, and its most repositories. */
const MAX_NAMED = 100;

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

const notAllowed = (): HttpError =>
  new HttpError({
    status: 405,
    type: "method-not-allowed",
    message: "Method Not Allowed",
  });

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "validation", message });

const gone = (): Response => new Response(null, { status: 204 });

/** Whose keys: `login`, and its Tenant. */
interface Whose {
  readonly login: string;
  readonly tenantId: number;
}

async function whoseOf(deps: Deps, login: string): Promise<Whose> {
  const account = await accountByLogin(deps.directory, login);
  if (account === undefined) throw notFound();
  return { login: account.login, tenantId: account.id };
}

/** A body's list of names: [] when it's left out. */
function namesIn(value: unknown, field: string): readonly string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > MAX_NAMED ||
    !value.every((n) => typeof n === "string" && n !== "")
  )
    throw invalid(
      field + ": a list of names, at most " + String(MAX_NAMED) + " of them",
    );
  return value as readonly string[];
}

/** The live agents `logins` name; 422 with every one there isn't. */
async function agentsOf(
  deps: Deps,
  logins: readonly string[],
): Promise<
  readonly {
    readonly agentId: number;
    readonly ownerId: number;
    readonly login: string;
  }[]
> {
  const found = await agentsByLogins(deps.directory, logins);
  const missing = logins.filter((l) => !found.has(l.toLowerCase()));
  if (missing.length > 0)
    throw new HttpError({
      status: 422,
      type: "no-agent",
      message: "There's no agent called " + missing.join(", "),
    });
  return [...found.values()].map(({ id, ownerId, login }) => ({
    agentId: id,
    ownerId,
    login,
  }));
}

/** The repositories `names` say, each `owner/name` or a name of the account's own; 422 with every one there isn't. */
async function reposOf(
  deps: Deps,
  whose: string,
  names: readonly string[],
): Promise<readonly number[]> {
  if (names.length === 0) return [];
  const found = await reposByNames(
    deps.directory,
    names.map((full) => {
      const slash = full.indexOf("/");
      return slash < 0
        ? { owner: whose, name: full }
        : { owner: full.slice(0, slash), name: full.slice(slash + 1) };
    }),
  );
  // Whose each is, the Tenant says: here only whether there is one.
  const missing = names.filter((_, i) => found[i] === undefined);
  if (missing.length > 0)
    throw new HttpError({
      status: 422,
      type: "no-repository",
      message: "There's no repository called " + missing.join(", "),
    });
  return found.flatMap((r) => (r === undefined ? [] : [r.id]));
}

const fullNameOf = (
  repo: { readonly owner: string; readonly name: string } | undefined,
): string | null => (repo === undefined ? null : repo.owner + "/" + repo.name);

interface Shown {
  readonly users: readonly {
    readonly agentId: number;
    readonly givenBy: number;
    readonly fromId: number | null;
  }[];
  readonly repositories: readonly { readonly repoId: number }[];
}

/**
 * Keys as the Tenant answers them, each agent, giver and repository with its name: null for one that's gone, and none
 * for a repository past the most one read names, which a list of many keys can reach.
 */
async function withNames<T extends Shown>(
  deps: Deps,
  keys: readonly T[],
): Promise<readonly unknown[]> {
  const asked = new Set(
    [
      ...new Set(keys.flatMap((k) => k.repositories.map((r) => r.repoId))),
    ].slice(0, MAX_NAMED),
  );
  const { accounts, agents, repos } = await namedByIdsWithRepos(
    deps.directory,
    keys.flatMap((k) =>
      k.users.flatMap((u) => [
        u.agentId,
        u.givenBy,
        ...(u.fromId === null ? [] : [u.fromId]),
      ]),
    ),
    [...asked],
  );
  const loginOf = (id: number): string | null =>
    agents.get(id)?.login ?? accounts.get(id)?.login ?? null;
  return keys.map((key) => ({
    ...key,
    users: key.users.map((u) => ({
      ...u,
      login: loginOf(u.agentId),
      givenByLogin: loginOf(u.givenBy),
      ...(u.fromId === null ? {} : { fromLogin: loginOf(u.fromId) }),
    })),
    repositories: key.repositories.map((r) => ({
      ...r,
      ...(asked.has(r.repoId)
        ? { fullName: fullNameOf(repos.get(r.repoId)) }
        : {}),
    })),
  }));
}

/** A page of the record of use, each agent and each repository it was working in with its name; null for one gone. */
async function usesNamed(
  deps: Deps,
  { uses, after }: Keys.UsedAnswer,
): Promise<Response> {
  const { agents, repos } = await namedByIdsWithRepos(
    deps.directory,
    uses.map((u) => u.by.id),
    [...new Set(uses.flatMap((u) => u.in))].slice(0, MAX_NAMED),
  );
  return json({
    uses: uses.map((u) => ({
      ...u,
      by: { ...u.by, login: agents.get(u.by.id)?.login ?? null },
      in: u.in.map((repoId) => ({
        repoId,
        fullName: fullNameOf(repos.get(repoId)),
      })),
    })),
    after,
  });
}

async function answered<T extends Shown>(
  deps: Deps,
  key: T,
  status = 200,
): Promise<Response> {
  const [named] = await withNames(deps, [key]);
  return json(named, status);
}

/** Save a key and give it in the same write, to everyone named until the same time; a refusal names each agent that couldn't use it by its login. */
async function save(
  deps: Deps,
  whose: Whose,
  body: Readonly<Record<string, unknown>>,
): Promise<Response> {
  const { agents, repositories, until: _until, mayPassOn: _may, ...key } = body;
  const until = KeyBodies.untilOf(body);
  const mayPassOn = KeyBodies.mayPassOnOf(body);
  const [given, repoIds] = await Promise.all([
    agentsOf(deps, namesIn(agents, "agents")),
    reposOf(deps, whose.login, namesIn(repositories, "repositories")),
  ]);
  try {
    return await answered(
      deps,
      await TenantClient.accountKeys.save(deps.tenant, whose, {
        ...key,
        agents: given.map(({ agentId, ownerId }) => ({
          agentId,
          ownerId,
          until,
          mayPassOn,
        })),
        repoIds,
        reposUntil: until,
      }),
      201,
    );
  } catch (error) {
    if (!(error instanceof HttpError) || error.errors === undefined)
      throw error;
    const logins = new Map(
      given.map((a) => ["agents." + String(a.agentId), a.login]),
    );
    throw new HttpError({
      status: error.status,
      type: error.type,
      message: error.message,
      errors: error.errors.map((e) => {
        const login = logins.get(e.field);
        return login === undefined ? e : { ...e, field: "agents." + login };
      }),
    });
  }
}

/**
 * @route /api/accounts/:login/keys, /asks and /asks/:id, /:name, and /uses, /agents/:agent and /repositories/:repo below it
 */
async function routeAccountKeys(
  call: RestCall,
  method: string,
  login: string,
  rest: readonly string[],
): Promise<Response> {
  const [name, area, to, ...more] = rest;
  if (more.length > 0 || rest.includes("")) throw notFound();
  const deps = await depsOf(call, WRITE_METER);
  signedIn(deps);
  const keys = TenantClient.accountKeys;
  // A key's own name is in capitals, so none is called this.
  if (name === "asks" && to === undefined)
    return await routeAsks(call, deps, method, login, area);
  if (name === undefined) {
    if (method !== "GET" && method !== "POST") throw notAllowed();
    const body = method === "POST" ? await bodyOf(call.request) : {};
    const whose = await whoseOf(deps, login);
    if (method === "POST") return await save(deps, whose, body);
    const answer = await keys.list(deps.tenant, whose);
    return json({ ...answer, keys: await withNames(deps, answer.keys) });
  }
  if (area === undefined) {
    if (method !== "GET" && method !== "PUT" && method !== "DELETE")
      throw notAllowed();
    const body = method === "PUT" ? await bodyOf(call.request) : {};
    const whose = await whoseOf(deps, login);
    if (method === "DELETE") {
      await keys.remove(deps.tenant, whose, name);
      return gone();
    }
    return await answered(
      deps,
      method === "GET"
        ? await keys.view(deps.tenant, whose, name)
        : await keys.change(deps.tenant, whose, name, body),
    );
  }
  if (area === "uses" && to === undefined) {
    if (method !== "GET") throw notAllowed();
    return await usesNamed(
      deps,
      await keys.used(
        deps.tenant,
        await whoseOf(deps, login),
        name,
        call.url.searchParams.get("after"),
      ),
    );
  }
  if ((area !== "agents" && area !== "repositories") || to === undefined)
    throw notFound();
  if (method !== "PUT" && method !== "DELETE") throw notAllowed();
  const body = method === "PUT" ? await bodyOf(call.request) : {};
  const whose = await whoseOf(deps, login);
  if (area === "agents") {
    const agent = await KeyBodies.agentOf(deps, to);
    if (method === "DELETE") {
      await keys.takeAway(deps.tenant, whose, name, agent.id);
      return gone();
    }
    return await answered(
      deps,
      await keys.give(deps.tenant, whose, name, agent.id, {
        ownerId: agent.ownerId,
        until: KeyBodies.untilOf(body),
        mayPassOn: KeyBodies.mayPassOnOf(body),
      }),
    );
  }
  const [repoId = 0] = await reposOf(deps, whose.login, [to]);
  if (method === "DELETE") {
    await keys.takeRepo(deps.tenant, whose, name, repoId);
    return gone();
  }
  return await answered(
    deps,
    await keys.giveRepo(deps.tenant, whose, name, repoId, {
      until: KeyBodies.untilOf(body),
    }),
  );
}

/** What agents have asked this person or organization for: GET all; GET, PUT (give it) or DELETE (say no) one. */
async function routeAsks(
  call: RestCall,
  deps: Deps,
  method: string,
  login: string,
  asked: string | undefined,
): Promise<Response> {
  const keys = TenantClient.accountKeys;
  if (asked === undefined) {
    if (method !== "GET") throw notAllowed();
    return json(await keys.asks(deps.tenant, await whoseOf(deps, login)));
  }
  if (!/^[1-9]\d{0,15}$/.test(asked)) throw notFound();
  const id = Number(asked);
  if (method !== "GET" && method !== "PUT" && method !== "DELETE")
    throw notAllowed();
  const body =
    method === "GET" || (method === "DELETE" && call.request.body === null)
      ? {}
      : await bodyOf(call.request);
  const whose = await whoseOf(deps, login);
  if (method === "PUT")
    return await answered(
      deps,
      await keys.answer(deps.tenant, whose, id, body),
    );
  if (method === "DELETE") {
    await keys.decline(deps.tenant, whose, id, body);
    return gone();
  }
  const { key, ...rest } = await keys.askAnswer(deps.tenant, whose, id);
  const [named = null] = key === null ? [] : await withNames(deps, [key]);
  return json({ ...rest, key: named });
}

/**
 * An agent asks for a key of whoever it belongs to: {name, where, why, repository?}, `repository` where it's working,
 * for the person deciding. One there isn't, or it can't see, says nothing: it's left out.
 *
 * @route POST /api/keys/asks
 */
async function askAt(call: RestCall): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  const { accountId, ownerId } = signedIn(deps);
  const { repository, ...body } = await bodyOf(call.request);
  if (
    repository !== undefined &&
    repository !== null &&
    (typeof repository !== "string" || !/^[^/]+\/[^/]+$/.test(repository))
  )
    throw invalid("repository: owner/name");
  // Asked as the agent: one it can't read answers as one there isn't, or the id kept would say it exists.
  const [owner = "", name = ""] = (repository ?? "").split("/");
  const { found } =
    owner === ""
      ? { found: [] }
      : await ReadsClient.readable(deps.reads, { names: [{ owner, name }] });
  return json(
    await TenantClient.accountKeys.ask(
      deps.tenant,
      { tenantId: ownerId ?? accountId },
      { ...body, repoId: found[0]?.repo.repoId ?? null },
    ),
    201,
  );
}

/**
 * An agent passes on a key it has, by its name, to an agent below it, for no longer than it may use it itself; and takes
 * it back. `of` says which when it has several of that name: `r12` or `a5`, as the 409 lists them.
 *
 * @route PUT, DELETE /api/keys/:name/agents/:agent
 */
async function routePassKey(
  call: RestCall,
  method: string,
  rest: readonly string[],
): Promise<Response> {
  const [name, area, to, ...more] = rest;
  if (name === "asks" && area === undefined) {
    if (method !== "POST") throw notAllowed();
    return await askAt(call);
  }
  if (
    name === undefined ||
    area !== "agents" ||
    to === undefined ||
    more.length > 0 ||
    rest.includes("")
  )
    throw notFound();
  if (method !== "PUT" && method !== "DELETE") throw notAllowed();
  const deps = await depsOf(call, WRITE_METER);
  const { accountId, ownerId } = signedIn(deps);
  const body = method === "PUT" ? await bodyOf(call.request) : {};
  const of = method === "PUT" ? body["of"] : call.url.searchParams.get("of");
  if (of !== undefined && of !== null && typeof of !== "string")
    throw invalid("of: which of your keys of that name, as r12 or a5");
  const agent = await KeyBodies.agentOf(deps, to);
  // The agent's home; a person has none to pass on, and their own Tenant says so.
  const home = { tenantId: ownerId ?? accountId };
  if (method === "PUT")
    await TenantClient.accountKeys.pass(
      deps.tenant,
      home,
      name.toUpperCase(),
      agent.id,
      {
        ownerId: agent.ownerId,
        until: KeyBodies.untilOf(body),
        scope: of ?? null,
      },
    );
  else
    await TenantClient.accountKeys.takeBack(
      deps.tenant,
      home,
      name.toUpperCase(),
      agent.id,
      of ?? null,
    );
  return gone();
}

export { routeAccountKeys, routePassKey };
