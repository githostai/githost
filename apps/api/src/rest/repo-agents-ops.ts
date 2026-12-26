// What a repository's agents are doing now, for its Agents page, and an organization's (docs/api/statuses.md):
//
//   GET /api/v3/repos/:owner/:repo/agents/now   the newest thing each said about it in the last day
//   GET /api/v3/orgs/:org/agents/now            the same of an organization's agents, as anyone may read it
//
// The organization's is one list for everyone, a member too, decided by its Tenant (repo's
// status-shown-ops.ts), so one copy answers them all. The rest of this is about a repository's.
//
// The Repo decides who may ask and what's shown, the same for everyone who may (repo's
// said/said-now-ops.ts). An agent retired or revoked since is left out here, where it's named.
//
// Signed out, many people watch one page, so they share one answer, kept for SHARED_S seconds by the
// edge: a hit reaches neither the Repo nor the owner's Tenant. Only what the Repo answers with no
// credential is kept, so a member's answer never is, and the beacon says it's still public before a
// copy is used. A copy can outlive the setting being turned off, or a removal, by its SHARED_S. The
// refusal while it's off is shared the same way: that's most repositories, and the limit here is wide.
import {
  accountByLogin,
  namedByIds,
  repoByName,
  type Reads,
} from "@githost/directory/read";
import { fetchDomain } from "@githost/lib/domain-fetch";
import { HttpError } from "@githost/lib/http-error";
import * as SaidClient from "@githost/repo/said-client";
import * as TenantClient from "@githost/repo/tenant";
import { serviceClaim } from "../claims/service-claims.ts";
import type { Bindings } from "../cloudflare.ts";
import { json, withheldHeader } from "./rest-http.ts";
import {
  READ_METER,
  callerOf,
  strangerWatching,
  type RestCall,
} from "./rest-ops.ts";
import { collab, fail, iso, linkTo, saidIssueOut } from "./statuses-ops.ts";

/** How long one shared answer is kept, in seconds. */
const SHARED_S = 5;
const CACHE = "agents-now";
const PAGE = 30;
const MAX_PAGE = 100;

/** An agent's newest, as REST answers it. */
interface AgentNow {
  readonly id: number;
  readonly at: string;
  readonly agent: { readonly id: number; readonly login: string };
  readonly text: string;
  /** The issue it names first. `repo` is empty for this repository, until it's answered (named()). */
  readonly issue: ReturnType<typeof saidIssueOut>;
}

/** A repository's whole list, and the permissions whose lack may have shortened it. */
interface Listed {
  readonly agents: readonly AgentNow[];
  readonly withheld?: readonly string[] | undefined;
}

/** A repository's whole list, its agents named (1 call for what they said, 1 for who they are). */
async function read(
  directory: Reads,
  access: ReturnType<typeof collab>,
  repoId: number,
): Promise<Listed> {
  const { statuses, withheld } = await SaidClient.now(access, repoId);
  const agents = await withNames(
    directory,
    statuses.map((s) => ({ ...s, id: s.statusId })),
    // The copy kept is one for every way of writing this repository's name.
    (s) => saidIssueOut(s, { repoId, repo: "" }),
  );
  return { agents, withheld };
}

/** Each with its agent's name (1 call); one retired or revoked since is left out. */
async function withNames<
  T extends {
    readonly id: number;
    readonly at: number;
    readonly agentId: number;
    readonly text: string;
  },
>(
  directory: Reads,
  statuses: readonly T[],
  issueOf: (s: T) => AgentNow["issue"],
): Promise<readonly AgentNow[]> {
  if (statuses.length === 0) return [];
  const { agents } = await namedByIds(
    directory,
    statuses.map((s) => s.agentId),
  );
  return statuses.flatMap((s) => {
    const agent = agents.get(s.agentId);
    return agent === undefined || agent.retiredAt !== undefined || agent.revoked
      ? []
      : [
          {
            id: s.id,
            at: iso(s.at),
            agent: { id: agent.id, login: agent.login },
            text: s.text,
            issue: issueOf(s),
          },
        ];
  });
}

/** The repository's id while a stranger may read it (RepoService's cached beacon, 1 call). */
async function publicId(
  env: Bindings,
  owner: string,
  name: string,
): Promise<number | undefined> {
  const res = await fetchDomain(
    env.RepoService,
    "https://repo.local/-/vis/" +
      encodeURIComponent(owner) +
      "/" +
      encodeURIComponent(name),
    { method: "GET", headers: {} },
  );
  if (!res.ok) return undefined;
  const body: unknown = await res.json();
  if (typeof body !== "object" || body === null) return undefined;
  const repoId: unknown = Reflect.get(body, "repoId");
  return Reflect.get(body, "public") === true && typeof repoId === "number"
    ? repoId
    : undefined;
}

/** What strangers are answered: the shared copy, or a new one kept for the next. A refusal is kept as null. */
async function shared(
  call: RestCall,
  owner: string,
  name: string,
): Promise<readonly AgentNow[]> {
  const repoId = await publicId(call.env, owner, name);
  if (repoId === undefined) throw fail(404, "Not Found");
  return await oneCopy(
    "https://agents-now.githost/" + String(repoId),
    async () => {
      const access = { RepoDomain: call.env.RepoDomain, token: undefined };
      return (await read(call.directory, access, repoId)).agents;
    },
  );
}

/**
 * The copy kept under `key`, or what `ask` answers, kept for the next. Named by id alone: the same list
 * whatever the page, the case of the name or the query.
 */
async function oneCopy(
  key: string,
  ask: () => Promise<readonly AgentNow[]>,
): Promise<readonly AgentNow[]> {
  const cache = await caches.open(CACHE).catch(() => undefined);
  const kept = await cache?.match(key).catch(() => undefined);
  // Written below, by this function alone.
  if (kept !== undefined)
    return opened(await kept.json<readonly AgentNow[] | null>());
  const list = await ask().catch((error: unknown) => {
    if (error instanceof HttpError && error.status === 404) return null;
    throw error;
  });
  await cache
    ?.put(
      key,
      Response.json(list, {
        headers: { "cache-control": "public, max-age=" + String(SHARED_S) },
      }),
    )
    .catch(() => undefined);
  return opened(list);
}

function opened(list: readonly AgentNow[] | null): readonly AgentNow[] {
  if (list === null) throw fail(404, "Not Found");
  return list;
}

/** Each with this repository's name where its issue is here. */
const named = (a: AgentNow, repo: string): AgentNow =>
  a.issue?.repo === "" ? { ...a, issue: { ...a.issue, repo } } : a;

/** A whole number from 1 in the query, or `otherwise`. */
function count(url: URL, name: string, otherwise: number): number {
  const given = url.searchParams.get(name);
  if (given === null) return otherwise;
  const n = Number(given);
  if (!Number.isSafeInteger(n) || n < 1)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: name + " is a whole number from 1",
    });
  return n;
}

/** @route GET /api/v3/repos/:owner/:repo/agents/now */
async function getAgentsNow(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const page = pageOf(call.url);
  let list: Listed;
  if (await strangerWatching(call))
    list = { agents: await shared(call, owner, name) };
  else {
    const caller = await callerOf(call, READ_METER);
    const repo = await repoByName(call.directory, owner, name);
    if (repo === undefined) throw fail(404, "Not Found");
    list = await read(call.directory, collab(call, caller), repo.id);
  }
  return answer(
    call.url,
    page,
    list.agents.map((a) => named(a, owner + "/" + name)),
    list.withheld,
  );
}

/** @route GET /api/v3/orgs/:org/agents/now */
async function getOrgAgentsNow(
  call: RestCall,
  login: string,
): Promise<Response> {
  const page = pageOf(call.url);
  if (!(await strangerWatching(call))) await callerOf(call, READ_METER);
  const org = await accountByLogin(call.directory, login);
  if (org === undefined || org.type !== "Organization")
    throw fail(404, "Not Found");
  const { env } = call;
  const list = await oneCopy(
    "https://agents-now.githost/orgs/" + String(org.id),
    async () => {
      const token = await serviceClaim(
        env.SERVICE_KEYS,
        {
          callee: "repo",
          purpose: "shown",
          acting: { kind: "anonymous" },
          rid: call.request.headers.get("cf-ray") ?? crypto.randomUUID(),
        },
        Date.now(),
      );
      const { statuses } = await TenantClient.shownStatuses(
        { TenantDomain: env.TenantDomain, token },
        { tenantId: org.id },
      );
      return await withNames(call.directory, statuses, ({ issue }) => ({
        repository_id: issue.repoId,
        repo: org.login + "/" + issue.repo,
        number: issue.number,
      }));
    },
  );
  return answer(call.url, page, list);
}

interface PageOf {
  readonly page: number;
  readonly limit: number;
}

const pageOf = (url: URL): PageOf => ({
  page: count(url, "page", 1),
  limit: Math.min(count(url, "per_page", PAGE), MAX_PAGE),
});

function answer(
  url: URL,
  { page, limit }: PageOf,
  list: readonly AgentNow[],
  withheld?: readonly string[],
): Response {
  const from = (page - 1) * limit;
  return json(list.slice(from, from + limit), 200, {
    ...linkTo(url, "page", from + limit < list.length ? page + 1 : null),
    ...withheldHeader(withheld),
    // Asked again each time, never answered from the reader's own copy: words taken back would stay.
    "Cache-Control": "private, no-cache",
  });
}

export { getAgentsNow, getOrgAgentsNow };
