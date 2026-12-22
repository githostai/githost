// GitHub's Codespaces REST API over a person's own codespaces (program#474; docs.github.com/en/rest/codespaces):
// the computers a person makes on githost for themselves and their agents, beside their agents' machines
// (codespaces.ts). Their paths and object are GitHub's, so `gh codespace create|view|stop|delete` and `gh api`
// read them as they read GitHub's.
//
// - `POST /user/codespaces` ({repository_id, ref, machine, devcontainer_path, display_name, idle_timeout_minutes,
//   retention_period_minutes}) and `POST /repos/{owner}/{repo}/codespaces` (the same, its repository by path):
//   one made, as the person's Account makes it (auth's POST /codespaces), which decides whether they may.
// - `GET /user/codespaces/{name}`, `PATCH …` ({display_name, machine}, as `gh codespace edit` sends), `GET …/machines`,
//   `POST …/start`, `POST …/stop`, `DELETE …`: one of their own, by name, at their
//   own Account: 404 to anyone else, a site administrator or an organization's owner included.
//
// A person's codespace's name is its display name as an address writes it, then 16 random letters and digits
// (auth's codespace.ts nameOf), and an agent's machine's ends with the agent's id in base36, 12 characters at
// most (codespaces.ts codespaceName): the last word's length says which a name is, with no lookup.
//
// The repository's setup runs as on GitHub where the repository is the person's own or an organization's they're a
// member of. Anybody else's, or a fork's, is a stranger's code: the page that makes one asks first, and this API
// has nowhere to ask, so it's skipped and the answer says so (skippedSetup).
import * as CodespaceClient from "@githost/auth/codespace-client";
import * as Codespace from "@githost/auth/codespace";
import { reposByIds, type DirectoryRepo } from "@githost/directory/read";
import { isAgentSize, type AgentSize } from "@githost/lib/agent-size";
import { machineOf } from "@githost/lib/codespace-machines";
import { HttpError } from "@githost/lib/http-error";
import { repoNamedShape } from "@githost/github-shapes/repos";
import { iso } from "@githost/github-shapes/time";
import { simpleUser, type Account } from "@githost/github-shapes/users";
import { connectionOf, type CodespaceConnection } from "./connection.ts";
import type { Deps } from "./deps.ts";
import { cloneUrl, namesOf, notFound, reposWith, signedIn } from "./names.ts";
import { repoByName } from "@githost/directory/read";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const OWN_BOUNDS = {
  // The repository (1) and its view as the caller (1), the Account's make (1), the person's name (1).
  createOwnCodespace: 4,
  // The Account (1), the person's name (1) and the repository as they read it (2).
  getOwnCodespace: 4,
  // The act (1), the read after it (1), the person's name (1) and the repository as they read it (2).
  actOnOwnCodespace: 5,
  deleteOwnCodespace: 1,
  // The Account's change, which answers it changed (1), the person's name (1) and the repository as they read it (2).
  changeOwnCodespace: 4,
} as const;

/** Whether `name` is one a person's own codespace could have, so it's asked of their Account alone. */
export const isOwnName = (name: string): boolean => Codespace.isName(name);

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "validation", message });

/** GitHub's create, as its body says it. */
export interface OwnCreate {
  readonly ref: string | null;
  readonly machine: AgentSize | null;
  readonly devcontainerPath: string | null;
  readonly displayName: string | null;
  readonly idleMinutes: number | null;
  readonly retentionMinutes: number | null;
}

const optionalString = (
  body: object,
  key: string,
  max: number,
): string | null => {
  const v: unknown = Reflect.get(body, key);
  // gh sends "" for what its person didn't say.
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || v.length > max)
    throw invalid(
      key + " must be a string of at most " + String(max) + " characters",
    );
  return v;
};

const optionalMinutes = (
  body: object,
  key: string,
  min: number,
  max: number,
): number | null => {
  const v: unknown = Reflect.get(body, key);
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max)
    throw invalid(
      key +
        " must be a whole number from " +
        String(min) +
        " to " +
        String(max),
    );
  return v;
};

const optionalName = (body: object): string | null =>
  optionalString(body, "display_name", Codespace.MAX_DISPLAY_NAME);

function optionalMachine(body: object): AgentSize | null {
  const machine = optionalString(body, "machine", 64);
  if (machine !== null && !isAgentSize(machine))
    throw invalid("machine must be one of GET …/codespaces/machines's names");
  return machine;
}

/** A create's body: GitHub's fields, each optional but the repository's. `location`, `geo` and the rest are GitHub's to place, and read as nothing here. */
export function ownCreateOf(body: unknown): OwnCreate {
  const b = typeof body === "object" && body !== null ? body : {};
  return {
    ref: optionalString(b, "ref", 255),
    machine: optionalMachine(b),
    devcontainerPath: optionalString(b, "devcontainer_path", 255),
    displayName: optionalName(b),
    idleMinutes: optionalMinutes(
      b,
      "idle_timeout_minutes",
      Codespace.IDLE_MINUTES.min,
      Codespace.IDLE_MINUTES.max,
    ),
    retentionMinutes: optionalMinutes(
      b,
      "retention_period_minutes",
      0,
      Codespace.RETENTION_MINUTES.max,
    ),
  };
}

/** `repository_id` of POST /user/codespaces. GitHub's `pull_request` form names one too, by its repository. */
export function repositoryIdOf(body: unknown): number {
  const b = typeof body === "object" && body !== null ? body : {};
  const pull: unknown = Reflect.get(b, "pull_request");
  const from: unknown =
    typeof pull === "object" && pull !== null
      ? Reflect.get(pull, "repository_id")
      : Reflect.get(b, "repository_id");
  if (typeof from !== "number" || !Number.isSafeInteger(from) || from < 1)
    throw invalid("repository_id must be a repository's id");
  return from;
}

/** GitHub's codespace object, for one of a person's own. */
export function ownCodespaceShape(
  origin: string,
  c: Codespace.Val,
  person: Account,
  repo: DirectoryRepo | undefined,
) {
  const url = origin + "/api/v3/user/codespaces/" + c.name;
  return {
    id: c.number,
    name: c.name,
    display_name: c.displayName,
    environment_id: c.id,
    owner: simpleUser(origin, person),
    billable_owner: simpleUser(origin, person),
    repository:
      repo === undefined
        ? null
        : repoNamedShape(
            { repoId: repo.id, name: repo.name },
            {
              origin,
              owner: {
                id: repo.ownerId,
                login: repo.owner,
                type: repo.ownerType,
              },
              cloneUrl: cloneUrl(origin, repo.owner, repo.name),
            },
          ),
    machine: machineOf(c.size),
    devcontainer_path: c.on?.devcontainerPath ?? null,
    prebuild: false,
    created_at: iso(c.createdAt),
    updated_at: iso(Math.max(c.stateAt, c.createdAt)),
    last_used_at: iso(c.lastUsedAt),
    state: c.state,
    url,
    // GitHub's counts as its machine last said, left out where nobody has looked since it came up.
    git_status: {
      ...(c.git === null
        ? {}
        : {
            ahead: c.git.ahead,
            behind: c.git.behind,
            has_unpushed_changes: c.git.ahead > 0,
            has_uncommitted_changes: c.git.uncommitted,
          }),
      ...(c.branch === null ? {} : { ref: c.branch }),
    },
    location: null,
    idle_timeout_minutes: c.idleMinutes,
    web_url: origin + "/codespaces/" + c.name,
    machines_url: url + "/machines",
    start_url: url + "/start",
    stop_url: url + "/stop",
    pulls_url: null,
    recent_folders: [],
    pending_operation: false,
    runtime_constraints: { allowed_port_privacy_settings: ["private"] },
    pending_operation_disabled_reason: null,
    idle_timeout_notice: null as string | null,
    retention_period_minutes: c.retentionMinutes,
    retention_expires_at: c.expiresAt === null ? null : iso(c.expiresAt),
    last_known_stop_notice: c.stateWhy,
  };
}

export type OwnCodespaceShape = ReturnType<typeof ownCodespaceShape>;

/**
 * `c` shaped, with its person's name and its repository as the caller reads it: null where they don't (any
 * more), as the agents' machines show one (#394): 3 calls. A fine-grained token (`narrowed`) gets 404 for one on a repository it
 * doesn't read: its name, ref and state are beyond the token as the repository's are.
 */
async function shaped(
  deps: Deps,
  person: number,
  c: Codespace.Val,
  narrowed: boolean,
): Promise<OwnCodespaceShape> {
  const repoId = c.on?.repoId ?? null;
  const [names, repos] = await Promise.all([
    namesOf(deps, [], [person]),
    reposWith(deps, [repoId]),
  ]);
  const account = names.accounts.get(person);
  if (account === undefined) throw notFound();
  const repo = repoId === null ? undefined : repos.get(repoId);
  if (narrowed && repo === undefined) throw notFound();
  return ownCodespaceShape(deps.origin, c, account, repo);
}

/** The caller, a person: an agent has no codespaces of its own (404, as GitHub answers one it can't see). */
function personOf(deps: Deps): number {
  const viewer = signedIn(deps);
  if (viewer.ownerId !== undefined && viewer.ownerId !== null) throw notFound();
  return viewer.accountId;
}

/** The repository a create names: by the path's owner and name, or by the body's repository_id. */
async function createdOn(
  deps: Deps,
  at: { readonly owner: string; readonly name: string } | undefined,
  raw: unknown,
): Promise<Awaited<ReturnType<typeof repoByName>>> {
  if (at !== undefined) return repoByName(deps.directory, at.owner, at.name);
  const id = repositoryIdOf(raw);
  return (await reposByIds(deps.directory, [id])).get(id);
}

/**
 * What whoever made `c` is told when its repository has a setup that was skipped, and how to run it; null when
 * none was. GitHub's create has one field for telling them anything, `idle_timeout_notice`: gh prints it as
 * "Notice: …".
 */
function skippedSetup(
  origin: string,
  c: Codespace.Val,
  repo: DirectoryRepo,
): string | null {
  if (c.on === null || c.on.devcontainerPath === null) return null;
  if (c.on.setupCommit !== null) return null;
  const name = repo.owner + "/" + repo.name;
  const page = new URLSearchParams({ repo: name, ref: c.on.ref });
  return (
    "The setup in " +
    c.on.devcontainerPath +
    " wasn't run, because " +
    name +
    " is a fork, or isn't yours or your organization's. To run it, make the codespace at " +
    origin +
    "/codespaces/new?" +
    page.toString() +
    ' with "Run the repository\'s setup" ticked.'
  );
}

/**
 * `POST /user/codespaces` or `POST /repos/{owner}/{repo}/codespaces`: one made on `repo`, which the caller
 * reads (404 otherwise), as their Account makes it and refuses it (auth's POST /codespaces). 201 and the
 * codespace, Queued while its machine comes up. 4 calls.
 */
export async function createOwnCodespace(
  deps: Deps,
  // By name from the path, or by the body's repository_id where the path names none.
  at: { readonly owner: string; readonly name: string } | undefined,
  raw: unknown,
): Promise<OwnCodespaceShape> {
  // Who's asking comes first: signed out is 401 whatever the body says, as on GitHub.
  const person = personOf(deps);
  const body = ownCreateOf(raw);
  const found = await createdOn(deps, at, raw);
  if (found === undefined) throw notFound();
  // Named before it's made: a codespace costs machine time, so nothing may fail once there is one, or
  // its person is told there's none and makes another (githost#858).
  const [view, names] = await Promise.all([
    deps.repo.get({ repoId: found.id }),
    namesOf(deps, [], [person]),
  ]);
  const account = names.accounts.get(person);
  if (view.visitor === true || account === undefined) throw notFound();
  const [made] = await CodespaceClient.make(
    deps.auth,
    { accountId: person },
    {
      displayName: body.displayName ?? found.name,
      // A name its person typed is its name, as on GitHub.
      ...(body.displayName === null ? {} : { numbered: false }),
      count: 1,
      repoId: found.id,
      ref: body.ref,
      devcontainerPath: body.devcontainerPath,
      setup: "if-yours",
      size: body.machine ?? "standard-1",
      idleMinutes: body.idleMinutes ?? Codespace.IDLE_MINUTES.default,
      retentionMinutes:
        body.retentionMinutes ?? Codespace.RETENTION_MINUTES.default,
      standingBy: false,
      key: null,
    },
  );
  if (made === undefined) throw new Error("the Account made none");
  return {
    ...ownCodespaceShape(deps.origin, made, account, found),
    idle_timeout_notice: skippedSetup(deps.origin, made, found),
  };
}

/**
 * `GET /user/codespaces/{name}`: one of the caller's own (4 calls); 404 for any other, and for a fine-grained
 * token (`narrowed`) one on a repository it doesn't read. `internal` (gh's `?internal=true`, for `ssh`, `cp`
 * and `ports`) adds `connection`, with the tunnel tokens their Account mints while it's theirs to be in; never
 * for a fine-grained token, which githost has no codespaces permission to give.
 */
export async function getOwnCodespaceOf(
  deps: Deps,
  name: string,
  narrowed: boolean,
  internal = false,
): Promise<OwnCodespaceShape & { readonly connection?: CodespaceConnection }> {
  const person = personOf(deps);
  if (!internal || narrowed) {
    const c = await CodespaceClient.get(deps.auth, { accountId: person }, name);
    return await shaped(deps, person, c, narrowed);
  }
  const { tunnel, ...c } = await CodespaceClient.getWithTunnel(
    deps.auth,
    { accountId: person },
    name,
  );
  const shape = await shaped(deps, person, c, narrowed);
  return {
    ...shape,
    connection: connectionOf(deps.origin, shape.name, tunnel),
  };
}

/** One act on `name` at the person's Account, refused 404 when it found none of theirs. */
async function act(
  deps: Deps,
  person: number,
  name: string,
  what: "start" | "stop" | "delete",
): Promise<void> {
  const [acted] = await CodespaceClient.act(
    deps.auth,
    { accountId: person },
    what,
    [name],
  );
  if (acted !== undefined && !acted.done && acted.why === "access-ended")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "Your access to this codespace's repository has ended, so it can't be started",
    });
  if (acted !== undefined && !acted.done && acted.why === "locked")
    throw new HttpError({
      status: 409,
      type: "locked",
      message:
        "This codespace stays stopped until you start it from its page: " +
        deps.origin +
        "/codespaces/" +
        encodeURIComponent(name),
    });
  if (acted === undefined || !acted.done) throw notFound();
}

/** `POST /user/codespaces/{name}/start` or `/stop`, then the codespace as it is now (4 calls). */
export async function actOnOwnCodespace(
  deps: Deps,
  name: string,
  what: "start" | "stop",
  narrowed: boolean,
): Promise<OwnCodespaceShape> {
  const person = personOf(deps);
  await act(deps, person, name, what);
  return await getOwnCodespaceOf(deps, name, narrowed);
}

/**
 * `PATCH /user/codespaces/{name}`: its `display_name` and `machine`, whichever are given, as their Account
 * changes them and refuses them, then the codespace as it is now (4 calls). A new machine type is its next
 * start's, as on GitHub: one that's running goes on as it is. GitHub's `recent_folders` is read as nothing here.
 */
export async function changeOwnCodespace(
  deps: Deps,
  name: string,
  raw: unknown,
  narrowed: boolean,
): Promise<OwnCodespaceShape> {
  const person = personOf(deps);
  const body = typeof raw === "object" && raw !== null ? raw : {};
  const displayName = optionalName(body);
  const size = optionalMachine(body);
  const changed = await CodespaceClient.change(
    deps.auth,
    { accountId: person },
    name,
    {
      ...(displayName === null ? {} : { displayName }),
      ...(size === null ? {} : { size }),
      evenIfDue: false,
    },
  );
  return await shaped(deps, person, changed, narrowed);
}

/** `DELETE /user/codespaces/{name}`: deleted, with everything on its disk (1 call). 202, as GitHub answers. */
export async function deleteOwnCodespace(
  deps: Deps,
  name: string,
): Promise<void> {
  const person = personOf(deps);
  await act(deps, person, name, "delete");
}
