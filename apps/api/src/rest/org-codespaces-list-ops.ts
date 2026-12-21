// The codespaces an organization's owners see, at GitHub's paths (docs/api/codespaces.md "What an
// organization's owners see"): those on its private and internal repositories, and any given its secrets.
// The org's Tenant checks the owner on the caller's own seal, and says nothing that opens one.
//
//   GET /orgs/:org/codespaces                      → {total_count, codespaces}, last used first
//   GET /orgs/:org/members/:username/codespaces    → the same, of one person
//   POST /orgs/:org/members/:username/codespaces/:codespace_name/stop    → the one stopped
//
// Each is GitHub's codespace object under a name of its own here, `codespace-<number>`: what its person
// calls it is theirs. githost adds `secrets`, the names of the organization's secrets it was given, and
// `access`, whether its person may use codespaces on that repository now.
import {
  accountsByIdsQuery,
  accountsByLoginsQuery,
  batch,
  reposByIds,
  type DirectoryRepo,
} from "@githost/directory/read";
import { repoNamedShape } from "@githost/github-shapes/repos";
import { iso } from "@githost/github-shapes/time";
import { simpleUser, type Account } from "@githost/github-shapes/users";
import { machineOf } from "@githost/lib/codespace-machines";
import { HttpError } from "@githost/lib/http-error";
import * as CodespaceClient from "@githost/auth/codespace-client";
import * as TenantClient from "@githost/repo/tenant";
import type { Deps } from "@githost/rest/deps";
import { cloneUrl, notFound } from "@githost/rest/names";
import {
  READ_METER,
  WRITE_METER,
  credentialed,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";
import { linkedResponse, pageQueryOf } from "./rest-http.ts";

/** Each route's subrequests beyond the caller's. */
const BOUNDS = {
  // The org and the person in one batch, its Tenant, then the page's people and repositories.
  list: 4,
  // The org and the person in one batch, its Tenant, the person's Account, then the repository.
  stop: 4,
} as const;

/** GitHub's page, when none is asked. */
const PER_PAGE = 30;
/** The longest login asked for. */
const MAX_LOGIN = 100;
/** What one is called here: its number on the organization's list. */
const NAME = /^codespace-([1-9][0-9]{0,14})$/;

/** The organization's id, and the person where one is named: 404 for either that isn't one. */
async function orgAndPerson(
  deps: Deps,
  orgLogin: string,
  username: string | null,
): Promise<{ readonly orgId: number; readonly person: Account | null }> {
  const asked = [orgLogin, ...(username === null ? [] : [username])];
  if (asked.some((l) => l === "" || l.length > MAX_LOGIN)) throw notFound();
  const [rows] = await batch(deps.directory, [
    accountsByLoginsQuery(asked),
  ] as const);
  const named = (login: string, type: string) =>
    rows.find((a) => a.asked === login.toLowerCase() && a.type === type);
  const org = named(orgLogin, "Organization");
  const person = username === null ? null : named(username, "User");
  if (org === undefined || person === undefined) throw notFound();
  return { orgId: org.id, person };
}

/** GitHub's codespace object, as an owner may read it. What would open it, or say what's in it, is null. */
function shape(
  origin: string,
  c: TenantClient.OrgCodespacesList.Entry,
  names: { readonly owner: Account; readonly repo: DirectoryRepo | undefined },
) {
  const { owner, repo } = names;
  return {
    id: c.id,
    name: "codespace-" + String(c.id),
    display_name: null,
    environment_id: null,
    owner: simpleUser(origin, owner),
    billable_owner: simpleUser(origin, owner),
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
    prebuild: null,
    created_at: iso(c.madeAt),
    updated_at: iso(Math.max(c.stateAt, c.usedAt)),
    last_used_at: iso(c.usedAt),
    state: c.state,
    state_at: iso(c.stateAt),
    // Empty until somebody has looked: there may be work that was never pushed.
    git_status:
      c.git === null
        ? {}
        : {
            ahead: c.git.ahead,
            has_unpushed_changes: c.git.ahead > 0,
            has_uncommitted_changes: c.git.uncommitted,
          },
    location: null,
    idle_timeout_minutes: null,
    url: null,
    web_url: null,
    machines_url: null,
    start_url: null,
    stop_url: null,
    pulls_url: null,
    recent_folders: [],
    secrets: c.secrets,
    access: c.access,
  };
}

/**
 * @route GET /api/v3/orgs/:org/codespaces
 * @route GET /api/v3/orgs/:org/members/:username/codespaces
 */
async function getOrgCodespaces(
  call: RestCall,
  orgLogin: string,
  username: string | null,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const q = pageQueryOf(call.url);
  if ("page" in q && q.page !== undefined && q.page > 1)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "page past the first: follow the Link header's next",
    });
  const { orgId, person } = await orgAndPerson(deps, orgLogin, username);
  const page = await TenantClient.codespacesList(
    deps.tenant,
    { tenantId: orgId },
    {
      accountId: person?.id ?? null,
      cursor: "cursor" in q ? (q.cursor ?? null) : null,
      limit: q.limit ?? PER_PAGE,
    },
  );
  const ids = [...new Set(page.codespaces.map((c) => c.accountId))];
  const [people, repos] = await Promise.all([
    ids.length === 0
      ? []
      : batch(deps.directory, [accountsByIdsQuery(ids)] as const).then(
          ([rows]) => rows,
        ),
    reposByIds(
      deps.directory,
      page.codespaces.flatMap((c) => (c.repoId === null ? [] : [c.repoId])),
    ),
  ]);
  const byId = new Map(people.map((a) => [a.id, a]));
  return linkedResponse(
    deps.origin,
    call.url,
    {
      total_count: page.total,
      // Someone whose account is gone has no codespaces: theirs leave the list as its deletion reaches it.
      codespaces: page.codespaces.flatMap((c) => {
        const a = byId.get(c.accountId);
        return a === undefined
          ? []
          : [
              shape(deps.origin, c, {
                owner: { id: a.id, login: a.login, type: a.type },
                repo: c.repoId === null ? undefined : repos.get(c.repoId),
              }),
            ];
      }),
    },
    page.next,
  );
}

/**
 * An owner stops one: the Tenant checks them and signs a claim for this one alone, which its person's
 * Account takes. The claim goes nowhere else.
 *
 * @route POST /api/v3/orgs/:org/members/:username/codespaces/:codespace_name/stop
 */
async function postStop(
  call: RestCall,
  orgLogin: string,
  username: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  credentialed(deps);
  const id = Number(NAME.exec(name)?.[1]);
  if (!Number.isSafeInteger(id)) throw notFound();
  const { orgId, person } = await orgAndPerson(deps, orgLogin, username);
  if (person === null) throw notFound();
  const stop = await TenantClient.codespaceStop(
    deps.tenant,
    { tenantId: orgId },
    id,
    person.id,
  );
  const now = await CodespaceClient.ownerStop(
    { AccountDomain: call.env.AccountDomain, token: stop.claim },
    { accountId: stop.accountId },
  );
  const { repoId } = stop.codespace;
  const repos = await reposByIds(
    deps.directory,
    repoId === null ? [] : [repoId],
  );
  return Response.json(
    shape(
      deps.origin,
      { ...stop.codespace, ...now },
      { owner: person, repo: repoId === null ? undefined : repos.get(repoId) },
    ),
  );
}

export { BOUNDS, getOrgCodespaces, postStop };
