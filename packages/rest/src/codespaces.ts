// GitHub's Codespaces REST API over githost's agents' machines (program#394; docs.github.com/en/rest/codespaces).
// A codespace is an agent's machine: the container githost runs it in, one per agent, which only an agent
// that has run in githost's own container has. Its paths and object are GitHub's, so `gh codespace
// list|view|stop` and `gh api …/start` read them as they read GitHub's.
//
// - `GET /user/codespaces` and `GET /repos/{owner}/{repo}/codespaces`: the person's own codespaces first, last
//   used first, as their Account lists them (own-codespaces.ts), then the caller's agents' machines, from
//   their owners' Tenants' listings (docs/contributing/runners.md), those last started for that repository for
//   the second. A person's own agents, and the agents of each organization they belong to whose chain they
//   head, as requireMachineOpener lets them open those and no others; leaving out one on someone else's
//   Claude login, as only that person may open it. At most MAX_OWNERS owners, their own first, as home
//   reads them: an organization past the last is left out of the list, and each of its agents still opens by
//   its name.
// - `GET /user/codespaces/{name}`, `POST …/start`, `POST …/stop`, `GET …/machines`: one, by the agent's
//   Account, which decides who may (requireMachineOpener: its person, a person in its chain, never a site
//   administrator; only the login's person where it runs on a Claude login).
// - `GET /repos/{owner}/{repo}/codespaces/machines`: the machine types, for a repository the caller reads.
//
// A codespace's name is `<owner>-<name>-<agent id in base36>`, lowercased: unique (the id) and stable (an
// agent's id never changes), URL-safe, and resolved by its id to the agent's Account with no lookup. A
// name whose words don't match the agent its id names is 404, so a stale or guessed one finds nothing.
//
// Who the codespace's `owner` is: the agent, whose machine it is (a Bot, with its `agent_owner`).
// `billable_owner` is the agent's owner, who pays for it. `repository` is the one its machine's last start
// was for, as a codespace is of one repository. Not known here, and left out rather than made up: `git_status`'s counts (its ref
// too), `location` (Cloudflare places a container itself), the repository's `private`.
//
// States are GitHub's, as the machine's transitions were last told to the agent's Account and its home
// Tenant's listing (stateOf): no read asks a container, and a list says the same as one codespace's read.
import { codespaceAct, getCodespace } from "@githost/auth/session-client";
import type * as Session from "@githost/auth/session";
import { isAgentId, reposByIds } from "@githost/directory/read";
import type { AgentSize } from "@githost/lib/agent-size";
import * as Tenant from "@githost/repo/tenant";
import { viewSources } from "@githost/repo/tenant";
import type { DirectoryRepo } from "@githost/directory/read";
import { machineOf, CODESPACE_MACHINES } from "@githost/lib/codespace-machines";
import { simpleUser, type Account } from "@githost/github-shapes/users";
import { repoNamedShape } from "@githost/github-shapes/repos";
import { readable as readReadable } from "@githost/repo/reads";
import type { MachineState } from "@githost/lib/machine-state";
import { iso } from "@githost/github-shapes/time";
import { HttpError } from "@githost/lib/http-error";
import type { Deps } from "./deps.ts";
import { MAX_OWNERS } from "./owners.ts";
import {
  cloneUrl,
  namesOf,
  notFound,
  readableRepo,
  signedIn,
} from "./names.ts";
import * as CodespaceClient from "@githost/auth/codespace-client";
import * as Codespace from "@githost/auth/codespace";
import {
  idKeyOf,
  cursorIs,
  cursorOf,
  keyOf,
  spanOf,
  type PageQuery,
} from "./page.ts";
import { ownCodespaceShape, type OwnCodespaceShape } from "./own-codespaces.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  // The repository by name (2) and the person's own (1), then on a page without any of those: the person's
  // organizations, each owner's listing, names, repositories (2). A page of their own names them (1).
  listOwnCodespaces: 7 + MAX_OWNERS,
  getOwnCodespace: 4,
  actOnCodespace: 5,
  codespaceMachines: 4,
  repoMachines: 2,
} as const;

/** A codespace's name: `<owner>-<name>-<id in base36>`, lowercased. */
export function codespaceName(agent: {
  readonly id: number;
  readonly owner: string;
  readonly name: string;
}): string {
  return (
    agent.owner +
    "-" +
    agent.name +
    "-" +
    agent.id.toString(36)
  ).toLowerCase();
}

/** The agent id a codespace's name ends with; undefined for a name no codespace has. */
export function agentIdOf(name: string): number | undefined {
  const m = /-([0-9a-z]{1,12})$/.exec(name);
  if (m === null || name.length > 256) return undefined;
  const id = parseInt(m[1] ?? "", 36);
  return Number.isSafeInteger(id) && isAgentId(id) ? id : undefined;
}

/**
 * The state GitHub would say: the machine's as last told, except where its agent's session already says
 * more (asked to start or stop, or at work), as one is told a moment before the other.
 */
export function stateOf(
  session: { readonly state: string },
  machine: MachineState,
): MachineState {
  if (session.state === "stopping") return "ShuttingDown";
  if (machine === "Available") return machine;
  if (session.state === "starting")
    return machine === "Queued" ? machine : "Starting";
  if (session.state === "running" || session.state === "unheard")
    return machine === "ShuttingDown" ? machine : "Available";
  return machine;
}

/** A codespace as the shape takes it, from a listing row or one agent's read. */
interface CodespaceFacts {
  readonly agentId: number;
  readonly displayName: string;
  readonly createdAt: number;
  readonly session: { readonly state: string; readonly since: number | null };
  readonly machine: {
    readonly size: AgentSize;
    readonly state: MachineState;
    readonly since: number;
    readonly idleMinutes: number | null;
  };
  readonly activitySince: number | null;
}

/** What names a codespace's people and repository. */
interface CodespaceNames {
  readonly agent: Account;
  readonly owner: Account;
  readonly repo: DirectoryRepo | undefined;
}

/** GitHub's codespace object. */
export function codespaceShape(
  origin: string,
  c: CodespaceFacts,
  n: CodespaceNames,
) {
  const [ownerLogin = "", agentName = ""] = n.agent.login.split("/");
  const name = codespaceName({
    id: c.agentId,
    owner: ownerLogin,
    name: agentName,
  });
  const url = origin + "/api/v3/user/codespaces/" + name;
  const touched = Math.max(c.createdAt, c.session.since ?? 0, c.machine.since);
  return {
    id: c.agentId,
    name,
    display_name: c.displayName === "" ? agentName : c.displayName,
    environment_id: String(c.agentId),
    owner: simpleUser(origin, n.agent),
    billable_owner: simpleUser(origin, n.owner),
    repository:
      n.repo === undefined
        ? null
        : repoNamedShape(
            { repoId: n.repo.id, name: n.repo.name },
            {
              origin,
              owner: {
                id: n.repo.ownerId,
                login: n.repo.owner,
                type: n.repo.ownerType,
              },
              cloneUrl: cloneUrl(origin, n.repo.owner, n.repo.name),
            },
          ),
    machine: machineOf(c.machine.size),
    devcontainer_path: null,
    prebuild: false,
    created_at: iso(c.createdAt),
    updated_at: iso(touched),
    last_used_at: iso(Math.max(touched, c.activitySince ?? 0)),
    state: stateOf(c.session, c.machine.state),
    url,
    git_status: {},
    location: null,
    // GitHub's null where there's none to say: its githostd hasn't reported yet, or idleness never shuts it (0).
    idle_timeout_minutes:
      c.machine.idleMinutes === 0 ? null : c.machine.idleMinutes,
    web_url:
      origin +
      "/agents/" +
      encodeURIComponent(ownerLogin) +
      "/" +
      encodeURIComponent(agentName) +
      "/codespace",
    machines_url: url + "/machines",
    start_url: url + "/start",
    stop_url: url + "/stop",
    pulls_url: null,
    recent_folders: [],
    pending_operation: false,
    // Only the private kind: a port is forwarded to whoever may open the machine, no further.
    runtime_constraints: { allowed_port_privacy_settings: ["private"] },
    pending_operation_disabled_reason: null,
    idle_timeout_notice: null,
    retention_period_minutes: null,
    retention_expires_at: null,
    last_known_stop_notice: null,
  };
}

export type CodespaceShape = ReturnType<typeof codespaceShape>;

/**
 * The repositories of some codespaces that the caller reads, by id: the directory's batch and repo's
 * readable read, side by side (2), none for none. One someone else started in a repository the caller
 * can't read shows no repository (#394): its name, owner and clone URL are not theirs to
 * learn here.
 */
export async function reposWith(
  deps: Deps,
  asked: readonly (number | null)[],
): Promise<Map<number, DirectoryRepo>> {
  const ids = [...new Set(asked.flatMap((id) => (id === null ? [] : [id])))];
  if (ids.length === 0) return new Map();
  const [found, reads] = await Promise.all([
    reposByIds(deps.directory, ids),
    readReadable(deps.reads, { names: [], ids }),
  ]);
  const read = new Set(reads.found.map((f) => f.repo.repoId));
  return new Map([...found].filter(([id]) => read.has(id)));
}

/** A page of codespaces in GitHub's envelope, and the cursor of the next. */
export interface CodespacesPage {
  readonly body: {
    readonly total_count: number;
    readonly codespaces: readonly (CodespaceShape | OwnCodespaceShape)[];
  };
  readonly next: string | null;
}

/**
 * `GET /user/codespaces` (`?repository_id=`) and `GET /repos/{owner}/{repo}/codespaces`: a page of the
 * caller's codespaces: their own first, last used first, as their Account lists them, then their agents'
 * machines they may open, by agent id. An agent, or anyone but a person, has none: only a person opens a
 * codespace. The cursor says which part a page resumes; a page holds one part, except that the agents'
 * machines start on the page where the person's own run out with none on it. Calls: the repository by name
 * when asked (1), the person's own (1), their names (1) or the agents' machines (agentsMachines).
 */
export async function listOwnCodespaces(
  deps: Deps,
  q: PageQuery,
  asked:
    | { readonly owner: string; readonly name: string }
    | { readonly id: number }
    | null,
): Promise<CodespacesPage> {
  const viewer = signedIn(deps);
  if (isAgentId(viewer.accountId) || (viewer.ownerId ?? null) !== null)
    return { body: { total_count: 0, codespaces: [] }, next: null };
  const { limit, skip } = spanOf(q);
  if (skip > 0)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "page past the first: follow the Link header's next",
    });
  let repo: number | null = null;
  if (asked !== null && "id" in asked) repo = asked.id;
  else if (asked !== null)
    repo = (await readableRepo(deps, asked.owner, asked.name)).id;
  if (q.cursor === undefined || cursorIs(q, "own")) {
    const own = await ownCodespaces(deps, viewer.accountId, repo, q, limit);
    if (own.body.codespaces.length > 0) return own;
    return agentsMachines(deps, viewer.accountId, repo, 0, limit);
  }
  return agentsMachines(deps, viewer.accountId, repo, idKeyOf(q), limit);
}

/** A page of the person's own codespaces, shaped (2 calls), and where the next resumes: theirs, or their agents'. */
async function ownCodespaces(
  deps: Deps,
  person: number,
  repoId: number | null,
  q: PageQuery,
  limit: number,
): Promise<CodespacesPage> {
  const key = keyOf(q, "own");
  const after = key === undefined ? null : Codespace.parseCursor(key);
  if (after === undefined)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "cursor isn't one this list gave",
    });
  const page = await CodespaceClient.list(
    deps.auth,
    { accountId: person },
    { repoId, waiting: false, after, limit },
  );
  if (page.codespaces.length === 0)
    return { body: { total_count: 0, codespaces: [] }, next: null };
  const names = await namesOf(
    deps,
    page.codespaces.flatMap((c) => (c.on === null ? [] : [c.on.repoId])),
    [person],
  );
  const account = names.accounts.get(person);
  if (account === undefined) throw notFound();
  const codespaces = page.codespaces.map((c) =>
    ownCodespaceShape(
      deps.origin,
      c,
      account,
      c.on === null ? undefined : names.repos.get(c.on.repoId),
    ),
  );
  return {
    // GitHub's count of the whole list: this page and at least one more, as the agents' machines may follow.
    body: { total_count: codespaces.length + 1, codespaces },
    next: page.next === null ? cursorOf("id", 0) : cursorOf("own", page.next),
  };
}

/**
 * A page of the person's agents' machines they may open, by agent id after `after`. Each owner's listing is
 * in id order, so one cursor resumes them all: a page is the lowest ids of the owners' own pages. Calls: the
 * person's organizations (1), each owner's listing (≤ MAX_OWNERS, at once: one index range each), the
 * owners' names (1) and the repositories (2).
 */
async function agentsMachines(
  deps: Deps,
  person: number,
  repo: number | null,
  afterId: number,
  limit: number,
): Promise<CodespacesPage> {
  const viewer = { accountId: person };
  const { sources } = await viewSources(deps.tenant, {
    tenantId: viewer.accountId,
  });
  const owners = [
    viewer.accountId,
    ...sources
      .filter((s) => s.role !== null && s.sourceId !== viewer.accountId)
      .map((s) => s.sourceId)
      .sort((a, b) => a - b),
  ].slice(0, MAX_OWNERS);
  const after = String(afterId);
  const answers = await Promise.allSettled(
    owners.map((tenantId) =>
      Tenant.listing(
        deps.tenant,
        { tenantId },
        {
          sort: "machine",
          incident: null,
          below: null,
          ready: false,
          withMe: false,
          creator: null,
          repo,
          after,
          limit,
        },
      ),
    ),
  );
  // The person's own must answer; an organization that doesn't is left out of this page.
  const pages = answers.flatMap((r, i) => {
    const tenantId = owners[i] ?? 0;
    if (r.status === "fulfilled") return [{ tenantId, page: r.value }];
    if (tenantId === viewer.accountId) throw r.reason;
    console.error("codespaces: an organization's listing", tenantId, r.reason);
    return [];
  });
  // Only the person whose Claude login one runs on may open it, and in an organization only the person
  // its chain starts from (requireMachineOpener), so only they see it listed.
  const all = pages
    .flatMap(({ tenantId, page }) =>
      page.agents.flatMap((a) =>
        a.machine === null ||
        !a.machine.mayOpen ||
        (tenantId !== viewer.accountId && a.headId !== viewer.accountId)
          ? []
          : [{ ...a, tenantId, machine: a.machine }],
      ),
    )
    .sort((x, y) => x.accountId - y.accountId);
  // Past the last of any owner's page there may be rows of its next page with lower ids than another's.
  const ends = pages.flatMap(({ page }) =>
    page.next === null ? [] : [Number(page.next)],
  );
  const upTo = ends.length === 0 ? Infinity : Math.min(...ends);
  const within = all.filter((a) => a.accountId <= upTo);
  const rows = within.slice(0, limit);
  const next =
    within.length > limit || ends.length > 0
      ? cursorOf("id", rows.at(-1)?.accountId ?? upTo)
      : null;
  if (rows.length === 0)
    return { body: { total_count: 0, codespaces: [] }, next };
  const [names, repos] = await Promise.all([
    namesOf(deps, [], [...new Set(rows.map((a) => a.tenantId))]),
    reposWith(
      deps,
      rows.map((a) => a.machine.repoId),
    ),
  ]);
  const codespaces = rows.flatMap((a) => {
    const owner = names.accounts.get(a.tenantId);
    if (owner === undefined) return [];
    return [
      codespaceShape(
        deps.origin,
        {
          agentId: a.accountId,
          displayName: a.name,
          createdAt: a.createdAt ?? 0,
          session: a.run,
          machine: a.machine,
          activitySince: null,
        },
        {
          agent: {
            id: a.accountId,
            login: owner.login + "/" + a.login,
            type: "Bot",
          },
          owner,
          repo:
            a.machine.repoId === null ? undefined : repos.get(a.machine.repoId),
        },
      ),
    ];
  });
  return {
    // GitHub's count of the whole list; a page that isn't the last says there's at least one more.
    body: {
      total_count: codespaces.length + (next === null ? 0 : 1),
      codespaces,
    },
    next,
  };
}

/** One codespace shaped from the agent's read, its names looked up (1 batch, and its repository's 1). */
async function shaped(
  deps: Deps,
  name: string,
  agentId: number,
  c: Session.Codespace,
): Promise<CodespaceShape> {
  const [names, repos] = await Promise.all([
    namesOf(deps, [], [agentId, c.ownerId]),
    reposWith(deps, [c.machine.repoId]),
  ]);
  const agent = names.accounts.get(agentId);
  const owner = names.accounts.get(c.ownerId);
  if (agent === undefined || owner === undefined) throw notFound();
  const shape = codespaceShape(
    deps.origin,
    { ...c, activitySince: null },
    {
      agent,
      owner,
      repo: c.machine.repoId === null ? undefined : repos.get(c.machine.repoId),
    },
  );
  // The words before its id name this agent, or it's no codespace of this name.
  if (shape.name !== name.toLowerCase()) throw notFound();
  return shape;
}

/** The agent a codespace's name names, or 404. */
function agentNamed(name: string): number {
  const id = agentIdOf(name.toLowerCase());
  if (id === undefined) throw notFound();
  return id;
}

/**
 * `GET /user/codespaces/{name}`: one, by the agent's Account (its machine rule; 404 to anyone else, or
 * where it has no machine). Calls: the Account (1), its names and repository (3).
 */
export async function getOwnCodespace(
  deps: Deps,
  name: string,
  internal = false,
): Promise<CodespaceShape & { readonly connection?: CodespaceConnection }> {
  signedIn(deps);
  const agentId = agentNamed(name);
  const c = await getCodespace(deps.auth, { accountId: agentId }, internal);
  const shape = await shaped(deps, name, agentId, c);
  const tunnel = c.tunnel ?? null;
  return internal && tunnel !== null
    ? { ...shape, connection: connectionOf(deps.origin, shape.name, tunnel) }
    : shape;
}

/**
 * How gh reaches a codespace (`?internal=true`: `gh codespace ssh`, `cp`, `ports`), GitHub's
 * `connection.tunnelProperties`: the Dev Tunnels management API on this instance's own origin, its
 * tunnel named as the codespace is, and the two tokens its Account minted for the reader. gh's SDK puts
 * the cluster in front of the host unless the host already starts with it, so the cluster is the host's
 * first label and the calls stay on this origin (runner-tunnel tried it with gh 2.108).
 */
export interface CodespaceConnection {
  readonly tunnelProperties: {
    readonly connectAccessToken: string;
    readonly managePortsAccessToken: string;
    readonly serviceUri: string;
    readonly tunnelId: string;
    readonly clusterId: string;
    readonly domain: string;
  };
}

/** The cluster and domain gh's SDK takes for this origin: its host's first label, and its host. */
export function tunnelClusterOf(origin: string): {
  readonly clusterId: string;
  readonly domain: string;
} {
  const url = new URL(origin);
  return { clusterId: url.hostname.split(".")[0] ?? "", domain: url.host };
}

function connectionOf(
  origin: string,
  name: string,
  tunnel: Session.CodespaceTunnel,
): CodespaceConnection {
  return {
    tunnelProperties: {
      connectAccessToken: tunnel.connect,
      managePortsAccessToken: tunnel.ports,
      serviceUri: new URL("/", origin).href,
      tunnelId: name,
      ...tunnelClusterOf(origin),
    },
  };
}

/**
 * `POST /user/codespaces/{name}/start` or `/stop`: GitHub's start (the machine woken, the agent left
 * asleep) or stop (an asleep agent's machine sent down; 409 while its agent works in it), then the
 * codespace. The name's words are checked before acting, against the directory (1). Calls: that, the
 * Account (1), its repository (2).
 */
export async function actOnCodespace(
  deps: Deps,
  name: string,
  act: "start" | "stop",
): Promise<CodespaceShape> {
  signedIn(deps);
  const agentId = agentNamed(name);
  // Nothing is woken or stopped by a name that isn't this agent's.
  const named = await namesOf(deps, [], [agentId]);
  const agent = named.accounts.get(agentId);
  const [owner = "", agentName = ""] = (agent?.login ?? "").split("/");
  if (
    agent === undefined ||
    named.retired.has(agentId) ||
    codespaceName({ id: agentId, owner, name: agentName }) !==
      name.toLowerCase()
  )
    throw notFound();
  const c = await codespaceAct(deps.auth, { accountId: agentId }, act);
  return await shaped(deps, name, agentId, c);
}

/** GitHub's machines list: every machine type. */
const machinesBody = () => ({
  total_count: CODESPACE_MACHINES.length,
  machines: CODESPACE_MACHINES,
});

/**
 * `GET /user/codespaces/{name}/machines`: the machine types it may move to, for one who may open it:
 * every size, as a start may name any (getOwnCodespace's 4).
 */
export async function codespaceMachines(deps: Deps, name: string) {
  await getOwnCodespace(deps, name);
  return machinesBody();
}

/** `GET /repos/{owner}/{repo}/codespaces/machines`: the machine types, for a repository the caller reads (2). */
export async function repoMachines(deps: Deps, owner: string, repo: string) {
  signedIn(deps);
  await readableRepo(deps, owner, repo);
  return machinesBody();
}
