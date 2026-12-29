// The Tenant Domain's typed client (backend-client): one function per route in tenant-routes.ts,
// each one DO subrequest. The caller mints the seal for the route's purpose (tenant-routes.ts names
// it) and passes it as `access.token`; a principal's route takes the principal's seal.

import type { Older } from "@githost/lib/older";
import * as SecretPlace from "@githost/lib/secret-place";
import type { Token as ClaimsToken } from "@githost/lib/claims";
import {
  pathSegment as seg,
  queryString as query,
  skipOf,
} from "../client-url.ts";
import {
  fetchDomain,
  formatAuthorization,
  type DomainResponse,
} from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import { reasonHeader } from "@githost/lib/reason";
import type * as Audit from "@githost/lib/audit";
import type * as AskedFor from "./asked-for/asked-for.ts";
import type * as Restores from "./stepped-in/restores.ts";
import type * as Directory from "./directory/directory.ts";
import type * as Feed from "./feed/feed.ts";
import type * as Listing from "./listing/listing.ts";
import type * as Spent from "./spent/spent.ts";
import type * as Ingest from "./ingest/ingest.ts";
import type * as Blocks from "./blocks/blocks.ts";
import type * as IssueTypes from "./issue-types/issue-types.ts";
import type * as Keys from "../keys/keys.ts";
import type * as NamesKept from "./names-kept/names-kept.ts";
import type * as AccountKeys from "./account-keys/account-keys.ts";
import type * as OrgCodespacesList from "./org-codespaces/org-codespaces-list.ts";
import type * as OrgCodespaces from "./org-codespaces/org-codespaces.ts";
import type * as Projects from "../projects/projects.ts";
import type * as Reach from "./reach/reach.ts";
import type * as WaitingList from "./reach/waiting-list.ts";
import * as WikiTextQuery from "./wiki-text/wiki-text-query.ts";
import * as DirectoryNarrow from "./directory/directory-narrow.ts";
import * as ReviewsNarrow from "./reviews/reviews-narrow.ts";
import type * as Reviews from "./reviews/reviews.ts";
import type * as Status from "./status/status.ts";
import type * as Tenant from "./tenant.ts";
import { objectName } from "./tenant.ts";
import type * as AgentTime from "./agent-time/agent-time.ts";
import type * as MachineTime from "./machine-time/machine-time.ts";
import type * as Places from "./places/places.ts";
import type * as Usage from "./usage/usage.ts";
import type * as Stops from "./stops/stops.ts";
import type * as Timeline from "./timeline/timeline.ts";
import type * as Needs from "./needs/needs.ts";
import type * as Views from "./views/views.ts";
import type * as Waiting from "./waiting/waiting.ts";

type Method = "GET" | "POST" | "PUT" | "DELETE" | "PATCH";

/** One call to the Tenant at `ref`; a non-2xx answer is thrown as the HttpError it carries. */
async function callTenant(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  method: Method,
  path: string,
  body?: unknown,
): Promise<DomainResponse> {
  const stub = access.TenantDomain.getByName(objectName(ref));
  const response = await fetchDomain(stub, "https://tenant.local" + path, {
    method,
    headers: {
      ...formatAuthorization(access.token),
      ...reasonHeader(access.reason),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

// tenant

/**
 * `POST /` (auth `construct`). 409 `constructed` once it exists; 400 `wrong-tenant` when the body
 * names another object; 422 `first-owner` when an org has no first owner (and isn't `ownerless`)
 * or a person has one.
 */
async function createTenant(
  access: Tenant.DomainAccess,
  body: Tenant.Construct,
): Promise<Tenant.Val> {
  return (await callTenant(access, body, "POST", "/", body)).json<Tenant.Val>();
}

/** `GET /` (a principal, or auth or repo `tenant`): the entity, and an org's base role. */
async function getTenant(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Tenant.Answer> {
  return (await callTenant(access, ref, "GET", "/")).json<Tenant.Answer>();
}

/** `DELETE /` (auth `delete`). Idempotent. */
async function deleteTenant(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<void> {
  await callTenant(access, ref, "DELETE", "/");
}

// ingest

/** `POST /replication/deliver` (auth or repo `replication`): ≤ MAX_DELIVER_EVENTS from one stream. */
async function deliverToTenant(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Ingest.DeliverBody,
): Promise<Ingest.DeliverAnswer> {
  return (
    await callTenant(access, ref, "POST", "/replication/deliver", body)
  ).json<Ingest.DeliverAnswer>();
}

// directory

/**
 * `GET /directory/repos` (signed out, a principal, or auth `list`). 400 `contract` for a cursor
 * from another sort or direction.
 */
async function listTenantRepos(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Directory.ListReposQuery,
): Promise<Directory.ListReposAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/directory/repos" +
        query({
          sort: q.sort,
          direction: q.direction,
          ownerId: q.ownerId,
          cursor: q.cursor,
          limit: q.limit,
          skip: skipOf(q),
          privacy: q.privacy ?? null,
          fork: q.fork === undefined ? null : String(q.fork),
          template: q.template === undefined ? null : "true",
        }),
    )
  ).json<Directory.ListReposAnswer>();
}

/** `POST /directory/repos/by-name` (a principal, or repo `resolve`). */
async function tenantReposByName(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Directory.ByNameBody,
): Promise<Directory.ByNameAnswer> {
  return (
    await callTenant(access, ref, "POST", "/directory/repos/by-name", body)
  ).json<Directory.ByNameAnswer>();
}

/** `GET /directory/repos/shown` (repo `shown`): which of at most 100 repositories are public, and which of those show everyone what agents say about them. */
async function shownTenantRepos(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  ids: readonly number[],
): Promise<Directory.ShownAnswer> {
  const path = "/directory/repos/shown?ids=" + ids.join(",");
  return await (
    await callTenant(access, ref, "GET", path)
  ).json<Directory.ShownAnswer>();
}

/** `GET /directory/repos/:repoId/agents` (repo `shown`): which of at most 100 agents have a role there. */
async function tenantAgentsWithRole(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  ids: readonly number[],
): Promise<readonly number[]> {
  const path =
    "/directory/repos/" + String(repoId) + "/agents?ids=" + ids.join(",");
  return (
    await (
      await callTenant(access, ref, "GET", path)
    ).json<Directory.WithRoleAnswer>()
  ).agents;
}

/** `GET /directory/search` (a principal). */
async function searchTenantRepos(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Directory.SearchQuery,
): Promise<Directory.SearchAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/directory/search" +
        query({
          q: q.q,
          ...(q.narrow === undefined
            ? {}
            : DirectoryNarrow.searchParams(q.narrow)),
          cursor: q.cursor,
          limit: q.limit,
        }),
    )
  ).json<Directory.SearchAnswer>();
}

/** `DELETE /directory/repos/:repoId` (repo `unlist`). 204 also when already gone. */
async function unlistTenantRepo(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  cause: Audit.Cause | null,
): Promise<void> {
  await callTenant(access, ref, "DELETE", "/directory/repos/" + seg(repoId), {
    cause,
  });
}

/** `POST /audit/copies` (repo `audit`): 204, the copies already here included. */
async function keepTenantAudit(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Audit.CopiesBody,
): Promise<void> {
  await callTenant(access, ref, "POST", "/audit/copies", body);
}

/** `POST /audit/restores` (S(api, admin)): a repository or account is about to be put back as it was (restores-ops.ts). */
async function noteTenantRestore(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  { act, on, to }: Restores.Restore,
): Promise<void> {
  await callTenant(access, ref, "POST", "/audit/restores", {
    act,
    kind: on.kind,
    id: on.id,
    to,
  });
}

/** `GET /audit`: a page of the audit log, newest first (an owner, or api's `admin`). */
/** `GET /ingest/refused` (S(api, admin)): the events this Tenant refused and keeps, a page. */
async function listTenantRefused(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: { readonly after: string | null; readonly limit: number | null },
): Promise<unknown> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/ingest/refused" + query({ after: q.after, limit: q.limit }),
    )
  ).json<unknown>();
}

/** `POST /ingest/replay` (S(api, admin)): a refused event applied again; whether it applied. */
async function replayTenantRefused(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: { readonly stream: unknown; readonly seq: unknown },
): Promise<unknown> {
  return (
    await callTenant(access, ref, "POST", "/ingest/replay", body)
  ).json<unknown>();
}

async function listTenantAudit(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: {
    readonly before: number | null;
    readonly limit: number;
    /** Only what this account did or began, by its id. */
    readonly by: number | null;
    readonly what: string | null;
    readonly why: string | null;
    /** Only what happened to this saved key, by its id (`r12.3`). */
    readonly key: string | null;
    /** Only what happened to this secret, and to who gets it. */
    readonly secret?: SecretPlace.Place | undefined;
  },
): Promise<Audit.Page> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/audit" +
        query({
          before: q.before,
          limit: q.limit,
          by: q.by,
          what: q.what,
          why: q.why,
          key: q.key,
          secret: q.secret === undefined ? null : SecretPlace.format(q.secret),
        }),
    )
  ).json<Audit.Page>();
}

/** `POST /directory/accounts/which` (repo `accounts` only: it answers who's held here). */
async function tenantAccountsWhich(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Directory.AccountsBody,
): Promise<Directory.AccountsAnswer> {
  return (
    await callTenant(access, ref, "POST", "/directory/accounts/which", body)
  ).json<Directory.AccountsAnswer>();
}

// reach

/** `GET /reach/role` (repo `authorize`). 400 `chain-too-long` past MAX_CHAIN. */
async function tenantRole(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.RoleQuery,
): Promise<Reach.RoleAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/role" +
        query({
          repoId: q.repoId,
          accountId: q.accountId,
          chain: q.chain.join(","),
          homeId: q.homeId,
          asker: q.asker ?? null,
          deletedOwner: q.deletedOwner ?? null,
        }),
    )
  ).json<Reach.RoleAnswer>();
}

/**
 * `GET /reach/standings/:accountId` (repo `authorize`, auth `replication`): whether an agent may act, at its home.
 * 404 when the home holds none: refuse the agent (fail closed).
 */
async function tenantStanding(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
): Promise<Reach.StandingAnswer> {
  return (
    await callTenant(access, ref, "GET", "/reach/standings/" + seg(accountId))
  ).json<Reach.StandingAnswer>();
}

/** `GET /reach/repos/:repoId/made` (repo `authorize`): the owner's agent that made it, or null. */
async function tenantMadeBy(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
): Promise<Reach.MadeAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/repos/" + seg(repoId) + "/made",
    )
  ).json<Reach.MadeAnswer>();
}

const keyQuery = (q: Reach.KeyQuery | Reach.AccountKeyQuery): string =>
  query({ repoId: q.repoId, accountId: q.accountId, homeId: q.homeId });

/** `GET /reach/account-key-standing` (repo `authorize`), at the Tenant of whoever's keys they are. */
async function tenantAccountKeyStanding(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.AccountKeyQuery,
): Promise<Keys.Stands> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/account-key-standing" + keyQuery(q),
    )
  ).json<Keys.Stands>();
}

/** `POST /reach/account-keys-admit` (repo `authorize`), at the agents' home. */
async function tenantAdmitAccountKeys(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Reach.AccountKeysAdmit,
): Promise<readonly Reach.AccountKeysAdmitted[]> {
  return (
    await callTenant(access, ref, "POST", "/reach/account-keys-admit", body)
  ).json<readonly Reach.AccountKeysAdmitted[]>();
}

/** `PUT /reach/agent-key-names` (repo `authorize`), at the agents' home. */
async function tenantNameAgentKeys(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Reach.AgentKeyNames,
): Promise<void> {
  await callTenant(access, ref, "PUT", "/reach/agent-key-names", body);
}

/** `PUT /reach/repo-keys` (repo `authorize`), at whoever has the repository. */
async function tenantCountRepoKeys(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Reach.RepoKeys,
): Promise<void> {
  await callTenant(access, ref, "PUT", "/reach/repo-keys", body);
}

/** `POST /reach/key-names` (repo `authorize`), at the agents' home: what each has of a key's name. */
async function tenantKeyNames(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  asked: readonly AccountKeys.NamesAsk[],
): Promise<readonly AccountKeys.NamesAnswer[]> {
  return (
    await callTenant(access, ref, "POST", "/reach/key-names", { asked })
  ).json<readonly AccountKeys.NamesAnswer[]>();
}

const accountKeyPath = (key: number | string): string =>
  "/account-keys/" + encodeURIComponent(String(key));

/** `/account-keys…` (the person themself, or an owner in person): the keys an account keeps for its agents. */
const accountKeys = {
  list: async (
    access: Tenant.DomainAccess,
    ref: Tenant.Ref,
  ): Promise<AccountKeys.Answer> =>
    (
      await callTenant(access, ref, "GET", "/account-keys")
    ).json<AccountKeys.Answer>(),
  view: async (
    access: Tenant.DomainAccess,
    ref: Tenant.Ref,
    /** Its number, or its name. */
    key: number | string,
  ): Promise<AccountKeys.View> =>
    (
      await callTenant(access, ref, "GET", accountKeyPath(key))
    ).json<AccountKeys.View>(),
  /** Every place that saves this name; `except`, a key's id (KeyPlace.formatKeyId), leaves that one out. */
  places: async (
    access: Tenant.DomainAccess,
    ref: Tenant.Ref,
    name: string,
    except: string | null,
  ): Promise<NamesKept.Answer> =>
    (
      await callTenant(
        access,
        ref,
        "GET",
        "/account-keys/names/" + encodeURIComponent(name) + query({ except }),
      )
    ).json<NamesKept.Answer>(),
  /** Every name saved there and in its repositories, a page from `after`; `find`, part of a name. */
  names: async (
    access: Tenant.DomainAccess,
    ref: Tenant.Ref,
    q: { readonly find: string; readonly after: string | null },
  ): Promise<NamesKept.List> =>
    (
      await callTenant(
        access,
        ref,
        "GET",
        "/names-kept" +
          query({ find: q.find === "" ? null : q.find, after: q.after }),
      )
    ).json<NamesKept.List>(),
  used: async (
    access: Tenant.DomainAccess,
    ref: Tenant.Ref,
    /** Its number, or its name. */
    key: number | string,
    after: string | null,
  ): Promise<Keys.UsedAnswer> =>
    (
      await callTenant(
        access,
        ref,
        "GET",
        accountKeyPath(key) + "/uses" + query({ after }),
      )
    ).json<Keys.UsedAnswer>(),
  /** The body as KeysParse.readAccountSave reads it. */
  save: async (
    access: Tenant.DomainAccess,
    ref: Tenant.Ref,
    body: unknown,
  ): Promise<AccountKeys.View> =>
    (
      await callTenant(access, ref, "POST", "/account-keys", body)
    ).json<AccountKeys.View>(),
  change: async (
    access: Tenant.DomainAccess,
    ref: Tenant.Ref,
    /** Its number, or its name. */
    key: number | string,
    body: unknown,
  ): Promise<AccountKeys.View> =>
    (
      await callTenant(access, ref, "PUT", accountKeyPath(key), body)
    ).json<AccountKeys.View>(),
  remove: async (
    access: Tenant.DomainAccess,
    ref: Tenant.Ref,
    /** Its number, or its name. */
    key: number | string,
  ): Promise<void> => {
    await callTenant(access, ref, "DELETE", accountKeyPath(key));
  },
  give: async (
    access: Tenant.DomainAccess,
    ref: Tenant.Ref,
    /** Its number, or its name. */
    key: number | string,
    agentId: number,
    body: {
      readonly ownerId: number;
      readonly until: number | null;
      readonly mayPassOn?: boolean | undefined;
    },
  ): Promise<AccountKeys.View> =>
    (
      await callTenant(
        access,
        ref,
        "PUT",
        accountKeyPath(key) + "/agents/" + seg(agentId),
        body,
      )
    ).json<AccountKeys.View>(),
  takeAway: async (
    access: Tenant.DomainAccess,
    ref: Tenant.Ref,
    /** Its number, or its name. */
    key: number | string,
    agentId: number,
  ): Promise<void> => {
    await callTenant(
      access,
      ref,
      "DELETE",
      accountKeyPath(key) + "/agents/" + seg(agentId),
    );
  },
  giveRepo: async (
    access: Tenant.DomainAccess,
    ref: Tenant.Ref,
    /** Its number, or its name. */
    key: number | string,
    repoId: number,
    body: { readonly until: number | null },
  ): Promise<AccountKeys.View> =>
    (
      await callTenant(
        access,
        ref,
        "PUT",
        accountKeyPath(key) + "/repositories/" + seg(repoId),
        body,
      )
    ).json<AccountKeys.View>(),
  /** Several uses at once, or everyone's of one key; those gone already stay gone. */
  takeUses: async (
    access: Tenant.DomainAccess,
    ref: Tenant.Ref,
    uses: readonly Keys.TakeRef[],
  ): Promise<void> => {
    await callTenant(access, ref, "POST", "/account-keys/take", { uses });
  },
  takeRepo: async (
    access: Tenant.DomainAccess,
    ref: Tenant.Ref,
    /** Its number, or its name. */
    key: number | string,
    repoId: number,
  ): Promise<void> => {
    await callTenant(
      access,
      ref,
      "DELETE",
      accountKeyPath(key) + "/repositories/" + seg(repoId),
    );
  },
  /** At an agent's home, as that agent: {name, where, why, repoId?}. */
  ask: async (
    access: Tenant.DomainAccess,
    ref: Tenant.Ref,
    body: unknown,
  ): Promise<Keys.AskMade> =>
    (
      await callTenant(access, ref, "POST", "/account-keys/asks", body)
    ).json<Keys.AskMade>(),
  asks: async (
    access: Tenant.DomainAccess,
    ref: Tenant.Ref,
  ): Promise<Keys.AsksAnswer> =>
    (
      await callTenant(access, ref, "GET", "/account-keys/asks")
    ).json<Keys.AsksAnswer>(),
  askAnswer: async (
    access: Tenant.DomainAccess,
    ref: Tenant.Ref,
    id: number,
  ): Promise<AccountKeys.AskAnswer> =>
    (
      await callTenant(access, ref, "GET", "/account-keys/asks/" + seg(id))
    ).json<AccountKeys.AskAnswer>(),
  answer: async (
    access: Tenant.DomainAccess,
    ref: Tenant.Ref,
    id: number,
    body: unknown,
  ): Promise<AccountKeys.View> =>
    (
      await callTenant(
        access,
        ref,
        "PUT",
        "/account-keys/asks/" + seg(id),
        body,
      )
    ).json<AccountKeys.View>(),
  decline: async (
    access: Tenant.DomainAccess,
    ref: Tenant.Ref,
    id: number,
    body: unknown,
  ): Promise<void> => {
    await callTenant(
      access,
      ref,
      "DELETE",
      "/account-keys/asks/" + seg(id),
      body,
    );
  },
  /** At an agent's home, as that agent: let one below it use a key it has by this name. */
  pass: async (
    access: Tenant.DomainAccess,
    ref: Tenant.Ref,
    name: string,
    agentId: number,
    body: {
      readonly scope: string | null;
      readonly ownerId: number;
      readonly until: number | null;
    },
  ): Promise<void> => {
    await callTenant(
      access,
      ref,
      "PUT",
      "/account-keys/passed/" +
        encodeURIComponent(name) +
        "/agents/" +
        seg(agentId),
      body,
    );
  },
  takeBack: async (
    access: Tenant.DomainAccess,
    ref: Tenant.Ref,
    name: string,
    agentId: number,
    scope: string | null,
  ): Promise<void> => {
    await callTenant(
      access,
      ref,
      "DELETE",
      "/account-keys/passed/" +
        encodeURIComponent(name) +
        "/agents/" +
        seg(agentId) +
        query({ scope }),
    );
  },
};

/** `GET /reach/key-standing` (repo `authorize`), at the repository's payer's. */
async function tenantKeyStanding(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.KeyQuery,
): Promise<Reach.KeyStanding> {
  return (
    await callTenant(access, ref, "GET", "/reach/key-standing" + keyQuery(q))
  ).json<Reach.KeyStanding>();
}

/** `GET /reach/key-grant` (repo `authorize`), at the agent's home. */
async function tenantKeyGrant(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  { accountId }: Pick<Reach.KeyQuery, "accountId">,
): Promise<Reach.KeyGrant> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/key-grant" + query({ accountId }),
    )
  ).json<Reach.KeyGrant>();
}

/** `GET /reach/key-saver` (repo `authorize`), at the home of the agent that saved a key. */
async function tenantKeySaver(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.KeySaverQuery,
): Promise<Reach.KeySaverAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/key-saver" + query({ accountId: q.accountId, above: q.above }),
    )
  ).json<Reach.KeySaverAnswer>();
}

/** `PUT /reach/agent-keys/:accountId` (repo `authorize`), at the agent's home. */
async function tenantNoteAgentKeys(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
  repoId: number,
): Promise<void> {
  await callTenant(access, ref, "PUT", "/reach/agent-keys/" + seg(accountId), {
    repoId,
  });
}

/** `GET /reach/agent-keys/:accountId` (a front's or auth's `reach`), at the agent's home. */
async function tenantAgentKeys(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
): Promise<Reach.AgentKeys> {
  return (
    await callTenant(access, ref, "GET", "/reach/agent-keys/" + seg(accountId))
  ).json<Reach.AgentKeys>();
}

/** `POST /reach/agents/:accountId/within` (auth `reach`): whether a token may hold what the agent does, at its home. */
async function tenantAgentWithin(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
  token: Pick<ClaimsToken, "scopes" | "repos">,
): Promise<{ readonly within: boolean }> {
  return (
    await callTenant(
      access,
      ref,
      "POST",
      "/reach/agents/" + seg(accountId) + "/within",
      { scopes: token.scopes, repos: token.repos },
    )
  ).json<{ readonly within: boolean }>();
}

/** `GET /reach/agent-keys/:accountId/uses` (a principal who may read the agent's pages), at its home. */
async function tenantAgentKeyUses(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
  after: number | null = null,
): Promise<Reach.AgentKeyUses> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/agent-keys/" + seg(accountId) + "/uses" + query({ after }),
    )
  ).json<Reach.AgentKeyUses>();
}

/** `GET /reach/keys-by/:accountId` (an owner): what somebody saved and gave in this Tenant's repositories. */
async function tenantKeysBy(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
  after: string | null = null,
): Promise<Reach.KeysBy> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/keys-by/" + seg(accountId) + query({ after }),
    )
  ).json<Reach.KeysBy>();
}

/** `POST /reach/members/which` (auth `members`, or a principal). 422 `too-many-ids` past MAX_WHICH. */
async function tenantMembersWhich(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Reach.WhichBody,
): Promise<Reach.WhichAnswer> {
  return (
    await callTenant(access, ref, "POST", "/reach/members/which", body)
  ).json<Reach.WhichAnswer>();
}

/**
 * `POST /reach/agents/:agentId/like` (repo `made-copy`, from the agent's home): a page of its maker's
 * rows at this Tenant given to it. The repository to go on after, or null.
 */
async function copyTenantLike(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  agentId: number,
  body: {
    readonly makerId: number;
    readonly path: string;
    readonly repos: readonly number[] | null;
    readonly cap: number;
    readonly after: number;
  },
): Promise<{ readonly next: number | null }> {
  return (
    await callTenant(
      access,
      ref,
      "POST",
      "/reach/agents/" + seg(agentId) + "/like",
      body,
    )
  ).json<{ readonly next: number | null }>();
}

/** `POST /reach/agents/:agentId/path` (repo `made-copy`, from the agent's home): its rows there take its path. */
async function moveTenantAgent(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  agentId: number,
  path: string,
): Promise<void> {
  await callTenant(
    access,
    ref,
    "POST",
    "/reach/agents/" + seg(agentId) + "/path",
    { path },
  );
}

/** `POST /reach/access/:repoId` (api `acceptance`): direct grants in bulk, at once. Idempotent. */
async function bulkTenantAccess(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  body: Reach.BulkAccessBody,
): Promise<void> {
  await callTenant(access, ref, "POST", "/reach/access/" + seg(repoId), body);
}

/** `POST /reach/roles` (repo `authorize`): each pair's role on this Tenant's repositories. */
async function tenantRoles(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Reach.RolesBody,
): Promise<Reach.RolesAnswer> {
  return (
    await callTenant(access, ref, "POST", "/reach/roles", body)
  ).json<Reach.RolesAnswer>();
}

/** `GET /reach/mentioned` (api or web `reach`, on the viewer's seal). 400 `chain-too-long` past MAX_CHAIN. */
async function tenantMentioned(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.MentionedQuery,
): Promise<Reach.MentionedAnswer> {
  const answer = await (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/mentioned" +
        query({
          repoId: q.repoId,
          agentId: q.agentId,
          chain: q.chain.join(","),
        }),
    )
  ).json<Older<Reach.MentionedAnswer, "offline">>();
  return { ...answer, offline: answer.offline ?? null };
}

/** `POST /reach/teams/which` (repo `teams`): slugs to the org's team ids. 422 `too-many-slugs`. */
async function tenantTeamsWhich(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Reach.TeamsWhichBody,
): Promise<Reach.TeamsWhichAnswer> {
  return (
    await callTenant(access, ref, "POST", "/reach/teams/which", body)
  ).json<Reach.TeamsWhichAnswer>();
}

/**
 * `POST /reach/teams/expand` (repo `teams`): whom ≤10 named teams hold between them now, a
 * page of ≤100 after `after`, when the writer is the org's member. 422 `too-many-slugs`.
 */
async function expandTenantTeams(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Reach.TeamsExpandBody,
): Promise<Reach.TeamsExpandAnswer> {
  return (
    await callTenant(access, ref, "POST", "/reach/teams/expand", body)
  ).json<Reach.TeamsExpandAnswer>();
}

/** `GET /reach/approvers` (repo `authorize`): the people who administer the repository, by id. */
async function tenantApprovers(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  except: number | null,
  ownerId?: number,
): Promise<Reach.ApproversAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/approvers" +
        query({
          repoId,
          ...(except === null ? {} : { except }),
          ...(ownerId === undefined ? {} : { owner: ownerId }),
        }),
    )
  ).json<Reach.ApproversAnswer>();
}

/** `GET /reach/assignable` (a reader of the repository, or repo `reads` on its seal): ids only; `reviews` adds who can only review. */
async function tenantAssignable(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  reviews = false,
): Promise<Reach.AssignableAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/assignable" +
        query({ repoId, ...(reviews ? { reviews: 1 } : {}) }),
    )
  ).json<Reach.AssignableAnswer>();
}

/** A page by id: where it resumes, its size, and what a numbered page passes over. */
const pageOf = (q: Reach.PageQuery): string =>
  query({ after: q.after, limit: q.limit, skip: skipOf(q) });

/** `GET /reach/members` (a principal inside): with `role`, only owners or only members. */
async function listTenantMembers(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.MembersQuery,
): Promise<Reach.MembersAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/members" +
        query({
          after: q.after,
          limit: q.limit,
          skip: skipOf(q),
          role: q.role,
          sort: q.sort === "login" ? q.sort : null,
          cursor: q.cursor ?? null,
        }),
    )
  ).json<Reach.MembersAnswer>();
}

/**
 * `GET /reach/public-members` (anyone, signed out too): the org's public members, paged as
 * listTenantMembers is; `total` counts the public ones of the role asked.
 */
async function listTenantPublicMembers(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.MembersQuery,
): Promise<Reach.MembersAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/public-members" +
        query({
          after: q.after,
          limit: q.limit,
          skip: skipOf(q),
          role: q.role,
          sort: q.sort === "login" ? q.sort : null,
          cursor: q.cursor ?? null,
        }),
    )
  ).json<Reach.MembersAnswer>();
}

/** `GET /reach/public-members/:accountId` (anyone, signed out too): whether their membership is public. */
async function isTenantPublicMember(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
): Promise<boolean> {
  return (
    await (
      await callTenant(
        access,
        ref,
        "GET",
        "/reach/public-members/" + seg(accountId),
      )
    ).json<Reach.PublicAnswer>()
  ).public;
}

/**
 * `PUT` (`shown`) or `DELETE /reach/public-members/:accountId` (that member alone): their own
 * membership made public or private. 403 `forbidden` for anyone else, 403 `not-a-member`, 422
 * `not-a-user` for an agent.
 */
async function setTenantPublicMember(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
  shown: boolean,
): Promise<void> {
  await callTenant(
    access,
    ref,
    shown ? "PUT" : "DELETE",
    "/reach/public-members/" + seg(accountId),
  );
}

/** `PUT /reach/members/:accountId` (an org owner). 409 `last-owner`, 422 `not-a-user`. */
async function putTenantMember(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
  body: Reach.MemberPut,
): Promise<Reach.Member> {
  return (
    await callTenant(
      access,
      ref,
      "PUT",
      "/reach/members/" + seg(accountId),
      body,
    )
  ).json<Reach.Member>();
}

/**
 * `PUT /reach/by-admin/members/:accountId` (S(api, admin)): a member a site administrator adds, with
 * no invitation. 409 `last-owner`, 422 `not-a-user`.
 */
async function putMemberByAdmin(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
  body: Reach.MemberPut,
): Promise<Reach.Member> {
  return (
    await callTenant(
      access,
      ref,
      "PUT",
      "/reach/by-admin/members/" + seg(accountId),
      body,
    )
  ).json<Reach.Member>();
}

/**
 * `PUT /reach/owners/:accountId` (S(api or web, admin)): an owner named for an organization nobody can run.
 * 409 `has-owner`, 422 `not-a-user`.
 */
async function nameTenantOwner(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
): Promise<Reach.Member> {
  return (
    await callTenant(
      access,
      ref,
      "PUT",
      "/reach/owners/" + seg(accountId),
      null,
    )
  ).json<Reach.Member>();
}

/** `POST /reach/owners/tell` (S(api or web, admin)): its owners written to the directory now. */
async function tellTenantOwners(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<void> {
  await callTenant(access, ref, "POST", "/reach/owners/tell", null);
}

/** `GET /reach/members/:accountId/leaving` (an org owner): what goes with it if it leaves. */
async function getTenantLeaving(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
): Promise<Reach.Leaving> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/members/" + seg(accountId) + "/leaving",
    )
  ).json<Reach.Leaving>();
}

/**
 * `DELETE /reach/members/:accountId` (an org owner, or the member leaving). 409 `last-owner`. `keep`: a
 * person keeps the repositories they were given by name.
 */
async function deleteTenantMember(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
  q: { readonly keep: boolean },
): Promise<void> {
  await callTenant(
    access,
    ref,
    "DELETE",
    "/reach/members/" + seg(accountId) + query({ keep: q.keep ? 1 : null }),
  );
}

/** `PUT /reach/base` (an org owner). */
async function putTenantBase(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Reach.BasePut,
): Promise<void> {
  await callTenant(access, ref, "PUT", "/reach/base", body);
}

/** `GET /reach/teams` (a principal). */
async function listTenantTeams(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.PageQuery,
): Promise<Reach.TeamsAnswer> {
  return (
    await callTenant(access, ref, "GET", "/reach/teams" + pageOf(q))
  ).json<Reach.TeamsAnswer>();
}

/** `GET /reach/teams?slug=` (a principal): a page by slug, after `after` ("" for the first). */
async function listTenantTeamsBySlug(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: { readonly after: string; readonly limit: number },
): Promise<Reach.TeamsAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/teams" + query({ slug: q.after, limit: q.limit }),
    )
  ).json<Reach.TeamsAnswer>();
}

/** `PUT /reach/teams/:teamId` (an org owner, or the team's maintainer). */
async function putTenantTeam(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  teamId: number,
  body: Reach.TeamPut,
): Promise<Reach.Team> {
  return (
    await callTenant(access, ref, "PUT", "/reach/teams/" + seg(teamId), body)
  ).json<Reach.Team>();
}

/** `DELETE /reach/teams/:teamId` (an org owner). */
async function deleteTenantTeam(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  teamId: number,
): Promise<void> {
  await callTenant(access, ref, "DELETE", "/reach/teams/" + seg(teamId));
}

/**
 * `PUT /reach/teams/:teamId/members/:accountId` (an owner, or the team's maintainer): onto the team
 * as `role`, or its role set; no role adds a member, or keeps the role it has. The role it has now.
 * 422 `not-a-member`.
 */
async function putTenantTeamMember(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  teamId: number,
  accountId: number,
  role?: Reach.TeamRole,
): Promise<Reach.TeamRole> {
  const body: Reach.TeamMemberPut = role === undefined ? {} : { role };
  const answer = await (
    await callTenant(
      access,
      ref,
      "PUT",
      "/reach/teams/" + seg(teamId) + "/members/" + seg(accountId),
      body,
    )
  ).json<Required<Reach.TeamMemberPut>>();
  return answer.role;
}

/** `DELETE /reach/teams/:teamId/members/:accountId` (an owner, or the team's maintainer). */
async function deleteTenantTeamMember(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  teamId: number,
  accountId: number,
): Promise<void> {
  await callTenant(
    access,
    ref,
    "DELETE",
    "/reach/teams/" + seg(teamId) + "/members/" + seg(accountId),
  );
}

/** `PUT /reach/teams/:teamId/grants/:repoId` (a repository admin). */
async function putTenantTeamGrant(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  teamId: number,
  repoId: number,
  body: Reach.GrantPut,
): Promise<void> {
  await callTenant(
    access,
    ref,
    "PUT",
    "/reach/teams/" + seg(teamId) + "/grants/" + seg(repoId),
    body,
  );
}

/** `DELETE /reach/teams/:teamId/grants/:repoId`. */
async function deleteTenantTeamGrant(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  teamId: number,
  repoId: number,
): Promise<void> {
  await callTenant(
    access,
    ref,
    "DELETE",
    "/reach/teams/" + seg(teamId) + "/grants/" + seg(repoId),
  );
}

/**
 * `PUT /reach/access/:repoId/:accountId` (a repository admin): a direct grant, a limit left out kept
 * as it is, and with `was`, refused (409 `access-changed`) where someone else changed the same part
 * since. Answers the grant in force.
 */
async function putTenantAccess(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  accountId: number,
  body: Reach.GrantChange,
): Promise<Reach.GrantPut> {
  return (
    await callTenant(
      access,
      ref,
      "PUT",
      "/reach/access/" + seg(repoId) + "/" + seg(accountId),
      body,
    )
  ).json<Reach.GrantPut>();
}

/** The same, S(auth, program): a program's start gives its lead write here, for the person who pressed it. */
async function putTenantAccessByProgram(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  accountId: number,
  cause: Audit.Cause,
): Promise<Reach.GrantPut> {
  return (
    await callTenant(
      access,
      ref,
      "PUT",
      "/reach/access/" + seg(repoId) + "/" + seg(accountId),
      { cause },
    )
  ).json<Reach.GrantPut>();
}

/**
 * `POST /reach/named` (auth `named`, on the maker's seal): repositories here, or "all", given to an
 * agent, or with no agent yet, which couldn't be.
 */
async function giveTenantNamed(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Reach.NamedBody,
): Promise<Reach.NamedAnswer> {
  return (
    await callTenant(access, ref, "POST", "/reach/named", body)
  ).json<Reach.NamedAnswer>();
}

/** `GET /reach/writers-bring` (an org owner): whether people may bring their own agents to its private repositories. */
async function writersBring(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Reach.WritersBringAnswer> {
  return (
    await callTenant(access, ref, "GET", "/reach/writers-bring")
  ).json<Reach.WritersBringAnswer>();
}

/** `GET /reach/base/only` (an org owner): who has nothing there but the base role. */
async function baseOnly(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Reach.BaseOnlyAnswer> {
  return (
    await callTenant(access, ref, "GET", "/reach/base/only")
  ).json<Reach.BaseOnlyAnswer>();
}

/** `PUT /reach/writers-bring` (an org owner): yes or no, and the setting as it then stands. */
async function setWritersBring(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  allowed: boolean,
): Promise<Reach.WritersBringAnswer> {
  return (
    await callTenant(access, ref, "PUT", "/reach/writers-bring", { allowed })
  ).json<Reach.WritersBringAnswer>();
}

/** `PUT /reach/by-admin/base` (S(api, admin)): the base role of an organization made with no owner. */
async function putBaseByAdmin(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Reach.BasePut,
): Promise<void> {
  await callTenant(access, ref, "PUT", "/reach/by-admin/base", body);
}

/**
 * `PUT /reach/by-admin/access/:repoId/:accountId` (S(api, admin)): a grant a site administrator gives,
 * with no invitation.
 */
async function putAccessByAdmin(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  accountId: number,
  body: Reach.GrantPut,
): Promise<void> {
  await callTenant(
    access,
    ref,
    "PUT",
    "/reach/by-admin/access/" + seg(repoId) + "/" + seg(accountId),
    body,
  );
}

/** `DELETE /reach/agents/:accountId/all`: its role on every repository of the Tenant's, taken from it. */
async function deleteTenantAgentAll(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
): Promise<void> {
  await callTenant(
    access,
    ref,
    "DELETE",
    "/reach/agents/" + seg(accountId) + "/all",
  );
}

/** `GET /reach/agents/:accountId/all/losing`: that role, and a page of who below loses what with it. */
async function getTenantLosing(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
  after: string | null,
): Promise<Reach.LosingAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/agents/" +
        seg(accountId) +
        "/all/losing" +
        (after === null ? "" : "?after=" + encodeURIComponent(after)),
    )
  ).json<Reach.LosingAnswer>();
}

/** `GET /reach/everywhere`: a page of the agents with a role on every repository of the Tenant's. */
async function getTenantEverywhere(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  page: {
    readonly after: string | null;
    readonly limit: number;
    /** Not the revoked, which can do nothing until they're restored. */
    readonly working?: boolean | undefined;
  },
): Promise<Reach.EverywhereAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/everywhere?limit=" +
        String(page.limit) +
        (page.working === true ? "&working=1" : "") +
        (page.after === null ? "" : "&after=" + encodeURIComponent(page.after)),
    )
  ).json<Reach.EverywhereAnswer>();
}

/** `DELETE /reach/access/:repoId/:accountId`. */
async function deleteTenantAccess(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  accountId: number,
): Promise<void> {
  await callTenant(
    access,
    ref,
    "DELETE",
    "/reach/access/" + seg(repoId) + "/" + seg(accountId),
  );
}

/** `GET /reach/people` (a principal): who holds a role on a repository, by login, and through what. */
async function tenantPeople(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.PeopleQuery,
): Promise<Reach.PeopleAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/people" +
        query({
          repoId: q.repoId,
          affiliation: q.affiliation,
          after: q.after,
          limit: q.limit,
          skip: skipOf(q),
        }),
    )
  ).json<Reach.PeopleAnswer>();
}

/** `GET /reach/people/by-role` (a principal): Members' groups, highest role first, people before agents. */
async function tenantPeopleByRole(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.PeopleByRoleQuery,
): Promise<Reach.PeopleByRoleAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/people/by-role" +
        query({
          repoId: q.repoId,
          role: q.role === undefined ? null : (q.role ?? "none"),
          find: q.find ?? null,
          everywhere: q.everywhere === true ? "1" : null,
          ref: q.ref ?? null,
          writesRef: q.writesRef === true ? "1" : null,
          after: q.after,
          limit: q.limit,
        }),
    )
  ).json<Reach.PeopleByRoleAnswer>();
}

/**
 * `GET /reach/users` (whoever is inside): the Users list by login, each with where they stand and
 * the repositories a grant gives more on, filtered to what a non-owner can see.
 */
async function tenantUsers(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.UsersQuery,
): Promise<Reach.UsersAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/users" + query({ after: q.after, limit: q.limit }),
    )
  ).json<Reach.UsersAnswer>();
}

/**
 * `GET /views/repos`, at the home: an agent's repositories (the agent, its chain, the Tenant's
 * owners) or the Tenant's person's (anyone signed in, filtered to what they see), the home's with
 * the role it acts with and the rest as granted (`effective` false).
 */
async function tenantAgentRepos(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Views.AgentReposQuery,
): Promise<Views.AgentReposAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/views/repos" +
        query({
          accountId: q.accountId,
          after: q.after,
          limit: q.limit,
        }),
    )
  ).json<Views.AgentReposAnswer>();
}

/** `POST /timeline/messages` (repo `timeline`, the Inbox's outbox), at the agents' home. */
async function tenantRecordMessages(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Timeline.RecordBody,
): Promise<Timeline.RecordAnswer> {
  return (
    await callTenant(access, ref, "POST", "/timeline/messages", body)
  ).json<Timeline.RecordAnswer>();
}

/** `POST /timeline/answers` (auth `answer-kept`), at the agent's home: what a person answered to a question of its own. */
async function keepTenantAnswer(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Timeline.Answered,
): Promise<void> {
  await callTenant(access, ref, "POST", "/timeline/answers", body);
}

/** An agent's timeline read, or one account's agents' together (`creatorId`). */
type TenantTimelineAsk = Omit<Timeline.Query, "of" | "what"> & {
  /** Acts only of these `what`s; absent or empty for every act. */
  readonly what?: readonly string[];
} & (
    | {
        readonly accountId: number;
        readonly creatorId?: undefined;
        readonly all?: undefined;
      }
    | {
        readonly creatorId: number;
        readonly accountId?: undefined;
        readonly all?: undefined;
      }
    | {
        readonly all: true;
        readonly accountId?: undefined;
        readonly creatorId?: undefined;
      }
    | {
        /** A set of agents homed there (at most Timeline.MAX_AGENTS). */
        readonly agentIds: readonly number[];
        readonly accountId?: undefined;
        readonly creatorId?: undefined;
        readonly all?: undefined;
      }
  );

/**
 * `GET /timeline`, at the agent's home: what it said (statuses), was told and told others (messages)
 * and pushed, newest first. Whoever reads its statuses reads all of it; the account named in `with`,
 * only their conversation.
 */
async function tenantAgentTimeline(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: TenantTimelineAsk,
): Promise<Timeline.Page> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/timeline" +
        query({
          accountId: q.accountId ?? null,
          creatorId: q.creatorId ?? null,
          all: q.all === true ? 1 : null,
          agentIds: "agentIds" in q ? q.agentIds.join(",") : null,
          with: q.with,
          kinds: q.kinds.length === 0 ? null : q.kinds.join(","),
          what:
            q.what === undefined || q.what.length === 0
              ? null
              : q.what.join(","),
          told: q.steering ? "steering" : null,
          before: q.before,
          limit: q.limit,
        }),
    )
  ).json<Timeline.Page>();
}

/**
 * `GET /stops/:accountId`, at the home (the agent, its chain, the Tenant's owners): what an agent
 * has going, in the repositories it last worked in (a call each, ≤ 20). 404 when it isn't stopped,
 * revoked or retired.
 */
async function tenantStopLeft(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
): Promise<Stops.Left> {
  return (
    await callTenant(access, ref, "GET", "/stops/" + seg(accountId))
  ).json<Stops.Left>();
}

/**
 * `GET /views/activity` (the agent, its chain, or the Tenant's owners), at the agent's home: what it
 * acted in at any Tenant, newest first, from `retainedSince`.
 */
async function tenantAgentActivity(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Views.ActivityQuery,
): Promise<Views.ActivityAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/views/activity" +
        query({
          accountId: q.accountId,
          kinds: q.kinds.length === 0 ? null : q.kinds.join(","),
          cursor: q.cursor,
          limit: q.limit,
        }),
    )
  ).json<Views.ActivityAnswer>();
}

/** `POST /statuses` (the agent acting), at its home: what it's on. */
async function sayTenantStatus(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Status.Saying,
): Promise<Status.UserVal> {
  return (
    await callTenant(access, ref, "POST", "/statuses", body)
  ).json<Status.UserVal>();
}

/** `PUT /user-status` (the account acting), at its home: GitHub's changeUserStatus. */
async function changeTenantUserStatus(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Status.UserDef,
): Promise<Status.UserVal> {
  return (
    await callTenant(access, ref, "PUT", "/user-status", body)
  ).json<Status.UserVal>();
}

/** `DELETE /user-status` (the account acting), at its home: it isn't on anything. */
async function clearTenantUserStatus(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<void> {
  await callTenant(access, ref, "DELETE", "/user-status");
}

/** `GET /statuses/inside` (an account's home, on its caller's seal): whether the caller is one of this owner's people or agents. */
async function isInsideForStatus(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<boolean> {
  return (
    await (
      await callTenant(access, ref, "GET", "/statuses/inside")
    ).json<{ readonly inside: boolean }>()
  ).inside;
}

/** `GET /statuses/:id` (as `GET /statuses`): one, by its id at this Tenant. */
async function getTenantStatus(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  id: number,
): Promise<Status.Val> {
  return (
    await callTenant(access, ref, "GET", "/statuses/" + seg(id))
  ).json<Status.Val>();
}

/**
 * `GET /statuses/newest` (a front, for its caller), at the agent's home: its newest status to a
 * caller who reads them, or the repositories to ask instead (SaidClient.newest puts the two together).
 */
async function newestTenantStatus(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  agentId: number,
): Promise<Status.Newest> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/statuses/newest" + query({ accountId: agentId }),
    )
  ).json<Status.Newest>();
}

/** `GET /views/writes` (api `codespaces-start`, or auth `repo-stands` or `session`, for the agent), at its home: where it may write. */
async function tenantAgentWrites(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  among: readonly number[],
): Promise<Views.Writes> {
  const writes = await (
    await callTenant(
      access,
      ref,
      "GET",
      "/views/writes" + query({ among: among.join(",") }),
    )
  ).json<Older<Views.Writes, "only">>();
  // A home on the release before doesn't say, which chooses nothing.
  return { ...writes, only: writes.only ?? null };
}

/** `GET /views/public` (web, for anyone), at the agent's home: the public repositories it last acted in. */
async function publicWorkOfAgent(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  agentId: number,
): Promise<Views.PublicWorked> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/views/public" + query({ accountId: agentId }),
    )
  ).json<Views.PublicWorked>();
}

/** `GET /statuses/shown` (api `shown`): what an organization's agents are doing, as anyone may read it. */
async function shownTenantStatuses(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Status.Shown> {
  return (
    await callTenant(access, ref, "GET", "/statuses/shown")
  ).json<Status.Shown>();
}

/** `DELETE /statuses/:id` (the agent that said it, or its owner): its words go, here and in every repository given a copy. */
async function removeTenantStatus(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  id: number,
): Promise<void> {
  await callTenant(access, ref, "DELETE", "/statuses/" + seg(id));
}

/** The same from a repository given a copy (repo `status`), which has judged it: everywhere but there. */
async function removeTenantStatusFrom(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  id: number,
  from: Status.RemovedFrom,
): Promise<void> {
  await callTenant(
    access,
    ref,
    "DELETE",
    "/statuses/" +
      seg(id) +
      query({
        repoId: from.repoId,
        by: from.by,
        at: from.at,
      }),
  );
}

/** `GET /statuses` (who answers for the agents asked about), at their home: newest first. */
async function listTenantStatuses(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Status.ListQuery,
): Promise<Status.List> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/statuses" +
        query({
          accountId: q.of.kind === "agent" ? q.of.accountId : null,
          creatorId: q.of.kind === "creator" ? q.of.accountId : null,
          before: q.before,
          limit: q.limit,
        }),
    )
  ).json<Status.List>();
}

/**
 * `GET /statuses/around` (mcp, for the agent acting), at its home: what it and those around it last
 * said. The caller leaves out statuses about repositories the agent can't read.
 */
async function statusesAroundAgent(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Status.Around> {
  return (
    await callTenant(access, ref, "GET", "/statuses/around")
  ).json<Status.Around>();
}

/** `GET /statuses/since` (mcp, for the agent acting), at its home: its last status and what it did since. */
async function statusSinceOfAgent(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Status.Since> {
  return (
    await callTenant(access, ref, "GET", "/statuses/since")
  ).json<Status.Since>();
}

/** `PUT /waiting/key` (repo `authorize`), at the agent's home: a key it asked for, or that the ask is over. */
async function tenantWaitsForKey(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Omit<Waiting.Key, "agentId">,
): Promise<void> {
  await callTenant(access, ref, "PUT", "/waiting/key", body);
}

/** `POST /waiting/closed`: the person asked closes it, without answering. */
async function closeQuestions(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Waiting.Closed,
): Promise<void> {
  await callTenant(access, ref, "POST", "/waiting/closed", body);
}

/** `GET /waiting` (mcp, for the agent acting), at its home or another owner's: what it's waiting on there. */
async function waitingOfAgent(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Waiting.Waiting> {
  return (
    await callTenant(access, ref, "GET", "/waiting")
  ).json<Waiting.Waiting>();
}

/** `GET /waiting/answers` (mcp, for the agent acting), at its home: who says the goal it set is done and waits for its answer. */
async function answersOwed(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Waiting.Answers> {
  return (
    await callTenant(access, ref, "GET", "/waiting/answers")
  ).json<Waiting.Answers>();
}

/** `GET /statuses/beside` (as `GET /statuses/around`): what its maker's agents said, newest first. */
async function statusesBesideAgent(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: { readonly before: number | null; readonly limit: number },
): Promise<Status.Beside> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/statuses/beside" + query({ before: q.before, limit: q.limit }),
    )
  ).json<Status.Beside>();
}

/** `GET /statuses/latest` (as `GET /statuses`): each agent with the newest thing it said, or null. */
async function latestTenantStatuses(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Status.LatestQuery,
): Promise<Status.LatestPage> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/statuses/latest" +
        query({
          creatorId: q.creatorId,
          repoId: q.repoId,
          after: q.after,
          limit: q.limit,
        }),
    )
  ).json<Status.LatestPage>();
}

/** `GET /reach/invitations` (a principal). */
async function listTenantInvitations(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.InvitationsQuery = {},
): Promise<Reach.InvitationsAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/invitations" +
        query({ kind: q.kind ?? null, repoId: q.repoId ?? null }),
    )
  ).json<Reach.InvitationsAnswer>();
}

/** `POST /reach/invitations` (an org owner, or a repository admin). */
async function createTenantInvitation(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Reach.InvitationAsk,
): Promise<Reach.Invitation> {
  return (
    await callTenant(access, ref, "POST", "/reach/invitations", body)
  ).json<Reach.Invitation>();
}

/** `DELETE /reach/invitations/:inviteId`: revoke, or decline as the invitee. */
async function deleteTenantInvitation(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  inviteId: number,
): Promise<void> {
  await callTenant(
    access,
    ref,
    "DELETE",
    "/reach/invitations/" + seg(inviteId),
  );
}

/** `POST /reach/invitations/:inviteId/accept` (the invitee). 403 `not-the-invitee`, 410 `invitation-expired`. */
async function acceptTenantInvitation(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  inviteId: number,
): Promise<Reach.Member | null> {
  const response = await callTenant(
    access,
    ref,
    "POST",
    "/reach/invitations/" + seg(inviteId) + "/accept",
  );
  return response.status === 204 ? null : response.json<Reach.Member>();
}

// usage

/** `POST /usage/reserve` (repo `admit`). 403 `over-limit` with a readable message. */
async function reserveTenantUsage(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Usage.ReserveBody,
): Promise<Usage.ReserveAnswer> {
  return (
    await callTenant(access, ref, "POST", "/usage/reserve", body)
  ).json<Usage.ReserveAnswer>();
}

/** `POST /usage/settle` (repo `usage`). Idempotent by id. */
async function settleTenantUsage(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Usage.SettleBody,
): Promise<void> {
  await callTenant(access, ref, "POST", "/usage/settle", body);
}

/** `POST /usage/images` (repo `usage`): a payer's image bytes in one repository, as they stand. */
async function countTenantImages(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Usage.ImagesBody,
): Promise<void> {
  await callTenant(access, ref, "POST", "/usage/images", body);
}

/** `POST /usage/minutes/admit` (repo `admit`): may an agent's or a codespace's machine start. 403 `over-limit`: it's told when it may. */
async function admitTenantMinutes(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  runnerId: string,
): Promise<void> {
  await callTenant(access, ref, "POST", "/usage/minutes/admit", { runnerId });
}

/** `POST /usage/ci/admit` (repo `admit`). */
async function admitTenantCi(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Usage.CiAdmitBody,
): Promise<Usage.CiAdmitAnswer> {
  return (
    await callTenant(access, ref, "POST", "/usage/ci/admit", body)
  ).json<Usage.CiAdmitAnswer>();
}

/** `POST /places` (repo `places`): what a holder has running and wants to start; which may. */
async function askTenantPlaces(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Places.Ask,
): Promise<Places.Answer> {
  return (
    await callTenant(access, ref, "POST", "/places", body)
  ).json<Places.Answer>();
}

/** `PUT /places` (api `places`): the operator's number for a kind. */
async function setTenantPlaces(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Places.Set,
): Promise<Places.State> {
  return (
    await callTenant(access, ref, "PUT", "/places", body)
  ).json<Places.State>();
}

/** `GET /places`: jobs and sessions at once, taken and waiting. */
async function getTenantPlaces(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Places.State> {
  return (await callTenant(access, ref, "GET", "/places")).json<Places.State>();
}

/** `POST /usage/ci/charge` (repo `usage`). Once per charge key per period. */
async function chargeTenantCi(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Usage.CiChargeBody,
): Promise<void> {
  await callTenant(access, ref, "POST", "/usage/ci/charge", body);
}

/** `POST /usage/agents/:agentId/ci` (repo `usage`), at the agent's owner. Once per charge key. */
async function addTenantAgentCi(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  agentId: number,
  body: AgentTime.CiBody,
): Promise<void> {
  await callTenant(
    access,
    ref,
    "POST",
    "/usage/agents/" + String(agentId) + "/ci",
    body,
  );
}

/** `GET /usage/agents/:agentId/time` (auth `usage`), at the agent's owner: what it used besides model calls. */
async function getTenantAgentTime(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  agentId: number,
  over: AgentTime.Over,
  spentSince: number | null,
): Promise<AgentTime.Val> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/usage/agents/" +
        String(agentId) +
        "/time?over=" +
        over +
        (spentSince === null ? "" : "&spent_since=" + String(spentSince)),
    )
  ).json<AgentTime.Val>();
}

/** `GET /usage/machines` (api or auth `usage`, or a principal): what cloud machines cost this month. */
async function getTenantMachines(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<MachineTime.Now> {
  return (
    await callTenant(access, ref, "GET", "/usage/machines")
  ).json<MachineTime.Now>();
}

/** `GET /usage/machines/most` (a principal): the same, with who used the most. */
async function getTenantMachinesMost(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<MachineTime.Most> {
  return (
    await callTenant(access, ref, "GET", "/usage/machines/most")
  ).json<MachineTime.Most>();
}

/** `GET /usage/machines/workflow` (a principal): what one workflow used of it; null when it used none. */
async function getTenantMachinesWorkflow(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  workflow: { readonly repoId: number; readonly path: string },
): Promise<MachineTime.WorkflowUse | null> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/usage/machines/workflow?repoId=" +
        String(workflow.repoId) +
        "&path=" +
        encodeURIComponent(workflow.path),
    )
  ).json<MachineTime.WorkflowUse | null>();
}

/** `PUT /usage/machines/own` (a principal): the most the account lets them cost a month itself. */
async function setTenantOwnMachineLimit(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: MachineTime.LimitSet,
): Promise<MachineTime.Most> {
  return (
    await callTenant(access, ref, "PUT", "/usage/machines/own", body)
  ).json<MachineTime.Most>();
}

/** `PUT /usage/machines` (api `places`): the most the site lets them cost a month. */
async function setTenantMachineLimit(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: MachineTime.LimitSet,
): Promise<MachineTime.State> {
  return (
    await callTenant(access, ref, "PUT", "/usage/machines", body)
  ).json<MachineTime.State>();
}

/** `POST /usage/engine` (repo `usage`). */
async function recordTenantEngine(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Usage.EngineBody,
): Promise<void> {
  await callTenant(access, ref, "POST", "/usage/engine", body);
}

/** `GET /usage` (auth or repo `usage`, or a principal). */
async function getTenantUsage(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Usage.UsageAnswer> {
  return (
    await callTenant(access, ref, "GET", "/usage")
  ).json<Usage.UsageAnswer>();
}

/** `GET /usage/deletion` (an organization's owner): what deleting it stops. */
async function getTenantDeletionFacts(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Usage.DeletionFacts> {
  return (
    await callTenant(access, ref, "GET", "/usage/deletion")
  ).json<Usage.DeletionFacts>();
}

// feed

/** `GET /feed/pull`, or `/feed/wikis` for kind wikis (a principal): one source's page for the merge. */
async function pullTenantFeed(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Feed.PullQuery,
): Promise<Feed.PullAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      (q.kind === "wikis" ? "/feed/wikis" : "/feed/pull") +
        query({
          kind: q.kind,
          cursor: q.cursor,
          limit: q.limit,
          sort: q.order?.sort ?? null,
          direction: q.order?.direction ?? null,
          filter: q.filter,
          state: q.state,
          after: q.after,
          q: q.q,
          reviewKind: q.reviewKind,
          repoId: q.repoId,
          actorId: q.actorId,
          kinds: q.kinds?.join(",") ?? null,
          ...(q.narrow === null ? {} : ReviewsNarrow.narrowParams(q.narrow)),
          ...(q.repos === undefined
            ? {}
            : DirectoryNarrow.reposParams(q.repos)),
          ...(q.search === undefined
            ? {}
            : DirectoryNarrow.searchParams(q.search)),
          ...(q.wikis === undefined ? {} : WikiTextQuery.narrowParams(q.wikis)),
        }),
    )
  ).json<Feed.PullAnswer>();
}

/** `GET /feed/head` (a principal inside the Tenant, or repo `head`). */
async function tenantFeedHead(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Feed.Head> {
  return (await callTenant(access, ref, "GET", "/feed/head")).json<Feed.Head>();
}

/** `GET /feed/events` (a principal). 410 `cursor-gone` outside the window. */
async function tenantFeedEvents(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Feed.EventsQuery,
): Promise<Feed.EventsAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/feed/events" +
        query({
          cursor: q.cursor,
          limit: q.limit,
          actorId: q.actorId,
          repoId: q.repoId,
        }),
    )
  ).json<Feed.EventsAnswer>();
}

/** `GET /feed/agents` (the owner, or an org's member): its agents, or those among `ids` (≤ 100). */
async function tenantFeedAgents(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  ids: readonly number[] | null = null,
): Promise<Feed.AgentsAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/feed/agents" + (ids === null ? "" : "?ids=" + ids.join(",")),
    )
  ).json<Feed.AgentsAnswer>();
}

/**
 * `GET /agents/listing`: a page of the owner's listing rows (docs/contributing/agents.md#the-row-every-list-reads), in tree order (or
 * the subtree below `below`, an id or a name), newest change first (or only those ready), by when
 * each last spoke (or only those `creator` made), or those with a machine (or a repository's).
 */
async function tenantListing(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Listing.Query,
): Promise<Listing.Page> {
  const params = new URLSearchParams({ sort: q.sort, limit: String(q.limit) });
  if (q.below !== null) params.set("below", String(q.below));
  if (q.spentSince !== undefined)
    params.set("spent_since", String(q.spentSince));
  if (q.ready) params.set("ready", "1");
  if (q.creator !== null) params.set("creator", String(q.creator));
  if (q.repo !== null) params.set("repo", String(q.repo));
  if (q.endedSince !== undefined)
    params.set("ended_since", String(q.endedSince));
  if (q.offSince !== undefined) params.set("off_since", String(q.offSince));
  if (q.withMe) params.set("with_me", "1");
  if (q.incident !== null) {
    params.set("cause", q.incident.cause);
    params.set("about", q.incident.about);
  }
  if (q.after !== null) params.set("after", q.after);
  return (
    await callTenant(access, ref, "GET", "/agents/listing?" + params.toString())
  ).json<Listing.Page>();
}

/** `GET /agents/incidents`: what stopped the owner's agents that nobody chose, most agents first. */
async function tenantIncidents(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Listing.Incidents> {
  return (
    await callTenant(access, ref, "GET", "/agents/incidents")
  ).json<Listing.Incidents>();
}

/** `GET /agents/spend?at=`: the team's spend in the days between `bounds`, and its leads'. */
async function tenantSpend(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  bounds: readonly number[],
): Promise<Older<Listing.Spending, "noLimit">> {
  return (
    await callTenant(access, ref, "GET", "/agents/spend?at=" + bounds.join(","))
  ).json<Older<Listing.Spending, "noLimit">>();
}

/** `GET /agents/spent?at=`: where the money went between `bounds`, by agent and by what for, or on their day `of`. */
async function tenantSpent(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  bounds: readonly number[],
  of?: number,
): Promise<Older<Spent.Val, "budgets">> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/agents/spent?at=" +
        bounds.join(",") +
        (of === undefined ? "" : "&of=" + String(of)),
    )
  ).json<Older<Spent.Val, "budgets">>();
}

/** Home's answer, from a Tenant that may not say yet who has no limit, or what the caller asked for that's done. */
type OlderHome = Omit<Older<Listing.Home, "askedFor">, "spend"> & {
  readonly spend: Older<Listing.Spending, "noLimit">;
};

/**
 * `GET /agents/home?at=&month=&since=`: what `spend` answers, what was spent on each day between `month`'s bounds, and
 * what got done since `since`, in one call.
 */
async function tenantHome(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  bounds: readonly number[],
  month: readonly number[],
  since: number,
): Promise<OlderHome> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/agents/home?at=" +
        bounds.join(",") +
        "&month=" +
        month.join(",") +
        "&since=" +
        String(since),
    )
  ).json<OlderHome>();
}

/** `GET /agents/said`: the newest words `latestStatuses` answers, and the agents the caller leads, in one call. */
async function tenantAgentsSaid(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: { readonly creatorId: number | null; readonly limit: number },
): Promise<Listing.Said> {
  const said = await (
    await callTenant(
      access,
      ref,
      "GET",
      "/agents/said" + query({ creatorId: q.creatorId, limit: q.limit }),
    )
  ).json<
    Omit<Listing.Said, "led"> & {
      readonly led: Older<Listing.Led, "finished">;
    }
  >();
  return { ...said, led: { ...said.led, finished: said.led.finished ?? [] } };
}

/** `POST /agents/startable` (repo `startable`): whether a mod could start each of ≤64 agents now, for one reader. */
async function tenantStartable(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Listing.StartableBody,
): Promise<Listing.StartableAnswer> {
  return (
    await callTenant(access, ref, "POST", "/agents/startable", body)
  ).json<Listing.StartableAnswer>();
}

/** `GET /agents/listing/rows`: the listing rows of `ids` (≤100), in their order; one it lacks left out.
 *  `withMe`: each with the caller's own conversation with it. `retired`: those that have retired too. */
async function tenantListingRows(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  ids: readonly number[],
  withMe = false,
  retired = false,
): Promise<Listing.Rows> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/agents/listing/rows?ids=" +
        ids.join(",") +
        (withMe ? "&with_me=1" : "") +
        (retired ? "&retired=1" : ""),
    )
  ).json<Listing.Rows>();
}

/** `GET /agents/listing/given`: the rows of the agents given `issue` (`owner/name#12`), of those the caller may know it of. */
async function tenantGiven(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  issue: string,
): Promise<Listing.Rows> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/agents/listing/given?issue=" + encodeURIComponent(issue),
    )
  ).json<Listing.Rows>();
}

/** `GET /agents/asked-for`: the agents whose goal, of those the caller may read, has the words typed; ≤100. */
async function tenantAskedFor(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  {
    q,
    limit,
    earlier = 0,
  }: Pick<AskedFor.Query, "q" | "limit"> &
    Partial<Pick<AskedFor.Query, "earlier">>,
): Promise<AskedFor.Found> {
  const found = await (
    await callTenant(
      access,
      ref,
      "GET",
      "/agents/asked-for?" +
        new URLSearchParams({
          q,
          limit: String(limit),
          earlier: String(earlier),
        }).toString(),
    )
  ).json<Older<AskedFor.Found, "whole">>();
  return { ...found, whole: found.whole ?? {} };
}

/** `GET /agents/asked`: a page of what the caller asked for themselves; ≤50. */
const tenantAskedByMe = async (
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  list: AskedFor.OwnQuery["list"],
  limit: number,
  before?: AskedFor.Place,
): Promise<AskedFor.OwnPage> =>
  (
    await callTenant(
      access,
      ref,
      "GET",
      "/agents/asked?" +
        new URLSearchParams({
          list,
          limit: String(limit),
          ...(before === undefined ? {} : { before: String(before.id) }),
          ...(before === undefined || before.at === null
            ? {}
            : { at: String(before.at) }),
        }).toString(),
    )
  ).json<AskedFor.OwnPage>();

/** `GET /agents/goals`: what the agent last said during each goal it had, set from `from` to `to`; ≤50. */
async function tenantSaidDuring(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  { of, from, to }: { of: number; from: number; to: number },
): Promise<AskedFor.During["said"]> {
  const during = await (
    await callTenant(
      access,
      ref,
      "GET",
      `/agents/goals?of=${String(of)}&from=${String(from)}&to=${String(to)}`,
    )
  ).json<AskedFor.During>();
  return during.said;
}

/** An agent's account tells the goals it was given between two moments again, as auth's replication seal. */
async function tenantTellGoals(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: AskedFor.ToldAgain,
): Promise<void> {
  await callTenant(access, ref, "PUT", "/agents/goals", body);
}

/** How one stands, also from a home that says only this much of it (75's, githost#1178). */
type StandsRead = Older<
  Feed.StandsSaid,
  "need" | "until" | "waits" | "teamWorks" | "unread" | "madeByYou"
>;

/** Its answer, also from a home that doesn't say yet how each stands (githost#1148). */
type AgentNowRead = Omit<Feed.AgentsNowAnswer["agents"][number], "stands"> & {
  readonly stands?: StandsRead | null | undefined;
};
interface AgentsNowRead extends Omit<
  Feed.AgentsNowAnswer,
  "agents" | "needing"
> {
  readonly agents: readonly AgentNowRead[];
  readonly needing?:
    | { readonly agents: readonly AgentNowRead[]; readonly more: boolean }
    | undefined;
}

/**
 * Where each of `ids` stands now, for the agents the caller reads statuses of; the rest refused. `needing`: also those
 * that need the caller below that agent, or `all`, whichever ids were asked of.
 */
async function tenantFeedAgentsNow(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  ids: readonly number[],
  needing: number | "all" | null = null,
): Promise<AgentsNowRead> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/feed/agents/now?ids=" +
        ids.join(",") +
        (needing === null ? "" : "&needing=" + String(needing)),
    )
  ).json<AgentsNowRead>();
}

// reviews

/** `GET /reviews` (a principal). */
async function tenantReviews(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reviews.Query,
): Promise<Reviews.ReviewsAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reviews" +
        query({
          filter: q.filter,
          state: q.state,
          repoId: q.repoId,
          kind: q.kind,
          q: q.q,
          sort: q.sort ?? null,
          ...(q.narrow === undefined
            ? {}
            : ReviewsNarrow.narrowParams(q.narrow)),
          cursor: q.cursor,
          limit: q.limit,
        }),
    )
  ).json<Reviews.ReviewsAnswer>();
}

// views

/** `POST /views/receive` (repo `views`): another Tenant's outbox items, in order, once. */
async function receiveTenantViews(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Views.ReceiveBody,
): Promise<Views.ReceiveAnswer> {
  return (
    await callTenant(access, ref, "POST", "/views/receive", body)
  ).json<Views.ReceiveAnswer>();
}

/** `POST /views/hide` (a principal, at their own home). */
async function hideTenantView(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Views.HideBody,
): Promise<void> {
  await callTenant(access, ref, "POST", "/views/hide", body);
}

/**
 * `GET /views/invitations` (a principal, at its home): what it has received, a page at a time; with
 * `accountId`, an agent's homed there, for whoever answers for it.
 */
async function tenantReceivedInvitations(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  cursor: string | null = null,
  accountId: number | null = null,
): Promise<Views.ReceivedAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/views/invitations" + query({ cursor, accountId }),
    )
  ).json<Views.ReceivedAnswer>();
}

/** `GET /views/held` (S(auth, remove)): what the person whose home this is holds elsewhere. */
async function tenantHeld(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Views.HeldAnswer> {
  return (
    await callTenant(access, ref, "GET", "/views/held")
  ).json<Views.HeldAnswer>();
}

/** `GET /views/sources` (a principal). */
async function tenantViewSources(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Views.SourcesAnswer> {
  return (
    await callTenant(access, ref, "GET", "/views/sources")
  ).json<Views.SourcesAnswer>();
}

/** `GET /views/needs` (a principal), at their own Tenant: how their agents stand, wherever they are. */
async function tenantViewNeeds(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Needs.Answer> {
  return (
    await callTenant(access, ref, "GET", "/views/needs")
  ).json<Needs.Answer>();
}

/** `PUT /views/sources/:sourceId` (a principal). */
async function putTenantViewSource(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  sourceId: number,
  body: Views.SourcePut,
): Promise<void> {
  await callTenant(access, ref, "PUT", "/views/sources/" + seg(sourceId), body);
}

/**
 * `GET /projects/standing` (a principal's seal, or mcp's for one): who the caller is to this owner, for a list. A Tenant
 * on the version before says nothing of teams or names, and a list shows nothing by them then.
 */
async function getStanding(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Projects.ListStanding> {
  const word = await (
    await callTenant(access, ref, "GET", "/projects/standing")
  ).json<Older<Projects.ListStanding, "teams" | "named">>();
  return { ...word, teams: word.teams ?? [], named: word.named ?? null };
}

/**
 * `POST /projects/standing` (a principal's seal, or none): the caller's standing, which of a
 * Project's items' repositories it reads here, and which of the Project's teams it's in.
 */
async function postStanding(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repos: readonly number[],
  teams: readonly number[] = [],
): Promise<Projects.StandingAnswer> {
  return (
    await callTenant(access, ref, "POST", "/projects/standing", {
      repos,
      teams,
    })
  ).json<Projects.StandingAnswer>();
}

/** `POST /projects/roles-ended` (S(repo, roles-ended)): of these accounts, those whose named roles ended here. */
async function rolesEnded(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountIds: readonly number[],
): Promise<Projects.RolesEndedAnswer> {
  return (
    await callTenant(access, ref, "POST", "/projects/roles-ended", {
      accountIds,
    })
  ).json<Projects.RolesEndedAnswer>();
}

/** `POST /projects/roles-changing` (S(repo, roles-changing)): whose roles on a Project are about to change. */
async function rolesChanging(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  change: Projects.RolesChanging,
): Promise<void> {
  await callTenant(access, ref, "POST", "/projects/roles-changing", change);
}

/** `POST /projects` (a principal's seal): createProjectV2, numbered and made. */
async function createProject(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: {
    readonly title: string;
    readonly ownerLogin: string;
    /** A copy's template (copyProjectV2). */
    readonly template?: Projects.ProjectTemplate | undefined;
  },
): Promise<Projects.ProjectVal> {
  return (
    await callTenant(access, ref, "POST", "/projects", body)
  ).json<Projects.ProjectVal>();
}

/** `GET /blocks`: whom the account or organization blocks, newest first (githost#363): itself, or its owners. */
async function listBlocks(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Blocks.Val[]> {
  return (await callTenant(access, ref, "GET", "/blocks")).json<Blocks.Val[]>();
}

/** `GET /blocks/:accountId`: whether it blocks them, as GitHub's 204 or 404 (404 is thrown). */
async function blockOf(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
): Promise<Blocks.Val> {
  return (
    await callTenant(access, ref, "GET", "/blocks/" + seg(accountId))
  ).json<Blocks.Val>();
}

/** `PUT /blocks/:accountId`: block them; 422 `has-standing` for a member or someone with a direct role here. */
async function putBlock(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
): Promise<void> {
  await callTenant(access, ref, "PUT", "/blocks/" + seg(accountId));
}

/** `DELETE /blocks/:accountId`: unblock them. */
async function deleteBlock(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
): Promise<void> {
  await callTenant(access, ref, "DELETE", "/blocks/" + seg(accountId));
}

/** `GET /removal` (S(auth or repo, org-removed)): its deletion mark, and repositories it still lists. */
async function removalOf(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Tenant.Removal> {
  return (
    await callTenant(access, ref, "GET", "/removal")
  ).json<Tenant.Removal>();
}

/** `POST /org-removed` (S(auth, org-removed)): the organization is removed for good, and its Tenant goes last. */
async function goWithOrg(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  at: number,
): Promise<Tenant.GoneAnswer> {
  return (
    await callTenant(access, ref, "POST", "/org-removed", {
      org: ref.tenantId,
      at,
    })
  ).json<Tenant.GoneAnswer>();
}

/** `GET /issue-types`: the organization's issue types, oldest first; [] for a person. */
async function listIssueTypes(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<IssueTypes.Val[]> {
  return (await callTenant(access, ref, "GET", "/issue-types")).json<
    IssueTypes.Val[]
  >();
}

/** `POST /issue-types` (an org owner): the Tenant picks the id. */
async function createIssueType(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: IssueTypes.Save,
): Promise<IssueTypes.Val> {
  return (
    await callTenant(access, ref, "POST", "/issue-types", issueTypeBody(body))
  ).json<IssueTypes.Val>();
}

/** `PUT /issue-types/:typeId` (an org owner): replaced whole. */
async function putIssueType(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  typeId: number,
  body: IssueTypes.Save,
): Promise<IssueTypes.Val> {
  return (
    await callTenant(
      access,
      ref,
      "PUT",
      "/issue-types/" + seg(typeId),
      issueTypeBody(body),
    )
  ).json<IssueTypes.Val>();
}

/** `DELETE /issue-types/:typeId` (an org owner). */
async function deleteIssueType(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  typeId: number,
): Promise<void> {
  await callTenant(access, ref, "DELETE", "/issue-types/" + seg(typeId));
}

/**
 * `GET /codespaces/use` (S(auth, codespace-use), for the person asked about): whether they may use
 * codespaces on this owner's repository. An owner that can't be reached throws, which is never a yes.
 */
async function codespacesUse(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
): Promise<OrgCodespaces.Use> {
  return (
    await callTenant(access, ref, "GET", "/codespaces/use" + query({ repoId }))
  ).json<OrgCodespaces.Use>();
}

/** `GET /codespaces/use/here` (S(repo, codespace-use)): that owner's answer alone, for a private fork of `repoId`. */
async function codespacesUseHere(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
): Promise<OrgCodespaces.Use> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/codespaces/use/here" + query({ repoId }),
    )
  ).json<OrgCodespaces.Use>();
}

/** `GET /codespaces/access` (an org owner): the setting, and a page of the people chosen. */
async function codespacesAccess(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  page: { readonly after: number; readonly limit: number },
): Promise<OrgCodespaces.Page> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/codespaces/access" + query({ after: page.after, limit: page.limit }),
    )
  ).json<OrgCodespaces.Page>();
}

/** `PUT /codespaces/access` (an org owner). */
async function setCodespacesAccess(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: OrgCodespaces.Set,
): Promise<void> {
  await callTenant(access, ref, "PUT", "/codespaces/access", body);
}

/** `POST` or `DELETE /codespaces/access/users` (an org owner). */
async function changeCodespacesUsers(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  act: "add" | "remove",
  ids: readonly number[],
): Promise<void> {
  await callTenant(
    access,
    ref,
    act === "add" ? "POST" : "DELETE",
    "/codespaces/access/users",
    { ids },
  );
}

/** `GET /codespaces/list` (an org owner): the codespaces on its repositories, last used first. */
async function codespacesList(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  ask: {
    readonly accountId: number | null;
    readonly cursor: string | null;
    readonly limit: number;
  },
): Promise<OrgCodespacesList.Entries> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/codespaces/list" +
        query({
          accountId: ask.accountId,
          cursor: ask.cursor,
          limit: ask.limit,
        }),
    )
  ).json<OrgCodespacesList.Entries>();
}

/** `PUT /codespaces/list/…` (S(auth, codespace-told), for its person): what theirs is now. */
async function codespaceTold(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  one: { readonly accountId: number; readonly codespaceId: string },
  is: OrgCodespacesList.Told,
): Promise<void> {
  const path =
    "/codespaces/list/" + seg(one.accountId) + "/" + seg(one.codespaceId);
  await callTenant(access, ref, "PUT", path, is);
}

/** `DELETE /codespaces/list/…` (S(auth, codespace-told), for its person): it's gone. */
async function codespaceGone(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  one: { readonly accountId: number; readonly codespaceId: string },
): Promise<void> {
  const path =
    "/codespaces/list/" + seg(one.accountId) + "/" + seg(one.codespaceId);
  await callTenant(access, ref, "DELETE", path);
}

/** `POST /codespaces/list/:id/stop` (an org owner): the claim that stops it at its person's Account. */
async function codespaceStop(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  id: number,
  accountId: number,
): Promise<OrgCodespacesList.Stop> {
  return (
    await callTenant(
      access,
      ref,
      "POST",
      "/codespaces/list/" + seg(id) + "/stop",
      {
        accountId,
      },
    )
  ).json<OrgCodespacesList.Stop>();
}

/** An issue type's wire body: GitHub's names. */
const issueTypeBody = (b: IssueTypes.Save) => ({
  name: b.name,
  is_enabled: b.isEnabled,
  description: b.description,
  color: b.color,
});

/** `POST /reach/teams` (an org owner): the Tenant picks the id. */
async function createTenantTeam(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Reach.TeamCreate,
): Promise<Reach.Team> {
  return (
    await callTenant(access, ref, "POST", "/reach/teams", body)
  ).json<Reach.Team>();
}

/** `GET /reach/teams/:teamId/members` (a principal), with their roles; `role` keeps those with it alone. */
async function listTenantTeamMembers(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  teamId: number,
  q: Reach.PageQuery,
  role?: Reach.TeamRole,
): Promise<Reach.TeamMembersAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/teams/" +
        seg(teamId) +
        "/members" +
        query({
          after: q.after,
          limit: q.limit,
          skip: skipOf(q),
          role: role ?? null,
        }),
    )
  ).json<Reach.TeamMembersAnswer>();
}

/** `GET /reach/teams/by-slug/:slug` (a principal inside): the team, and whether `accountId` is on it and as what. */
async function tenantTeamNamed(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  slug: string,
  accountId?: number,
): Promise<Reach.TeamNamedAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/teams/by-slug/" +
        seg(slug) +
        query({ account: accountId ?? null }),
    )
  ).json<Reach.TeamNamedAnswer>();
}

/** The path of team `slug`'s grant on `repoId`. */
const slugGrantPath = (slug: string, repoId: number): string =>
  "/reach/team-slugs/" + seg(slug) + "/grants/" + seg(repoId);

/** `GET /reach/team-slugs/:slug/grants/:repoId` (inside the org): the team and its role; 404 none. */
async function getTenantTeamGrantBySlug(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  slug: string,
  repoId: number,
): Promise<{ readonly team: Reach.Team; readonly role: Reach.Role }> {
  return (
    await callTenant(access, ref, "GET", slugGrantPath(slug, repoId))
  ).json<{ readonly team: Reach.Team; readonly role: Reach.Role }>();
}

/** `PUT /reach/team-slugs/:slug/grants/:repoId {role}` (an org owner). */
async function putTenantTeamGrantBySlug(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  slug: string,
  repoId: number,
  role: Reach.Role,
): Promise<void> {
  await callTenant(access, ref, "PUT", slugGrantPath(slug, repoId), { role });
}

/** `DELETE /reach/team-slugs/:slug/grants/:repoId` (an org owner). */
async function deleteTenantTeamGrantBySlug(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  slug: string,
  repoId: number,
): Promise<void> {
  await callTenant(access, ref, "DELETE", slugGrantPath(slug, repoId));
}

/** `GET /reach/team-slugs/:slug/repos` (inside the org): a team's repositories, a page by id. */
async function listTenantTeamRepos(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  slug: string,
  q: Reach.PageQuery,
): Promise<Reach.TeamReposAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/team-slugs/" + seg(slug) + "/repos" + pageOf(q),
    )
  ).json<Reach.TeamReposAnswer>();
}

/** Which page of who has access, and whether it's of a deleted repository. */
const accessPageOf = (q: Reach.AccessPageQuery | undefined): string =>
  query({
    after: q?.after ?? null,
    limit: q?.limit ?? null,
    skip: q === undefined ? null : skipOf(q),
    deleted: q?.deleted === true ? "true" : null,
  });

/** `GET /reach/repos/:repoId/teams` (a repository maintainer): a page by team id. */
async function listTenantRepoTeams(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  q?: Reach.AccessPageQuery,
): Promise<Reach.RepoTeamsAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/repos/" + seg(repoId) + "/teams" + accessPageOf(q),
    )
  ).json<Reach.RepoTeamsAnswer>();
}

/** `GET /reach/repos/:repoId/grants` (a repository admin, or S(api, admin)): a page by account id. */
async function listTenantGrants(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  q?: Reach.AccessPageQuery,
): Promise<Reach.GrantsAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/repos/" + seg(repoId) + "/grants" + accessPageOf(q),
    )
  ).json<Reach.GrantsAnswer>();
}

/** `GET /reach/repos/:repoId/shut-out` (a repository admin, or S(api, admin)): a page by account id. */
async function listTenantShutOut(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  q?: Reach.AccessPageQuery,
): Promise<Reach.ShutOutAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/repos/" + seg(repoId) + "/shut-out" + accessPageOf(q),
    )
  ).json<Reach.ShutOutAnswer>();
}

/** `GET /reach/waiting`: a page of a repository's unanswered invitations. */
async function listWaiting(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  after: number,
  deleted = false,
): Promise<WaitingList.WaitingPage> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/waiting" +
        query({ repoId, after, deleted: deleted ? "true" : null }),
    )
  ).json<WaitingList.WaitingPage>();
}

/** `GET /reach/repos/:repoId/returning` (its owner): who gets access back when a deleted repository is restored. */
async function tenantReturning(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
): Promise<Reach.ReturningAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/repos/" + seg(repoId) + "/returning",
    )
  ).json<Reach.ReturningAnswer>();
}

const makersOf = (repoId: number): string =>
  "/reach/repos/" + seg(repoId) + "/makers";

/** `GET /reach/repos/:repoId/makers`: the owner's agents that made it. */
async function listMakers(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  deleted = false,
): Promise<WaitingList.Makers> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      makersOf(repoId) + query({ deleted: deleted ? "true" : null }),
    )
  ).json<WaitingList.Makers>();
}

export { copyTenantLike as copyLike, moveTenantAgent as moveAgent };

export {
  callTenant,
  listBlocks,
  blockOf,
  putBlock,
  rolesChanging,
  rolesEnded,
  deleteBlock,
  listWaiting as invitationsWaiting,
  listMakers as makers,
  tenantReturning as returning,
  getStanding as standing,
  postStanding as standingWith,
  createProject,
  listIssueTypes as issueTypes,
  removalOf as removal,
  goWithOrg,
  createIssueType,
  putIssueType,
  deleteIssueType,
  codespacesUse,
  codespacesUseHere,
  codespacesAccess,
  setCodespacesAccess,
  changeCodespacesUsers,
  codespacesList,
  codespaceTold,
  codespaceGone,
  codespaceStop,
  listTenantGrants as grants,
  listTenantShutOut as shutOut,
  createTenantTeam as createTeam,
  listTenantTeamMembers as teamMembers,
  tenantTeamNamed as teamNamed,
  listTenantRepoTeams as repoTeams,
  listTenantTeamRepos as teamRepos,
  getTenantTeamGrantBySlug as teamGrantBySlug,
  putTenantTeamGrantBySlug as putTeamGrantBySlug,
  deleteTenantTeamGrantBySlug as deleteTeamGrantBySlug,
  acceptTenantInvitation as acceptInvitation,
  admitTenantCi as admitCi,
  admitTenantMinutes as admitMinutes,
  askTenantPlaces as askPlaces,
  addTenantAgentCi as addAgentCi,
  getTenantAgentTime as agentTime,
  getTenantMachines as machines,
  getTenantMachinesMost as machinesMost,
  getTenantMachinesWorkflow as machinesWorkflow,
  getTenantPlaces as places,
  setTenantMachineLimit as setMachineLimit,
  setTenantOwnMachineLimit as setOwnMachineLimit,
  setTenantPlaces as setPlaces,
  chargeTenantCi as chargeCi,
  createTenant as create,
  createTenantInvitation as createInvitation,
  deleteTenant as delete,
  deleteTenantAccess as deleteAccess,
  deleteTenantInvitation as deleteInvitation,
  deleteTenantMember as deleteMember,
  deleteTenantTeam as deleteTeam,
  deleteTenantTeamGrant as deleteTeamGrant,
  deleteTenantTeamMember as deleteTeamMember,
  deliverToTenant as deliver,
  getTenant as get,
  getTenantLeaving as leaving,
  getTenantUsage as usage,
  getTenantDeletionFacts as deletionFacts,
  hideTenantView as hideView,
  listTenantInvitations as invitations,
  listTenantMembers as members,
  listTenantPublicMembers as publicMembers,
  isTenantPublicMember as isPublicMember,
  setTenantPublicMember as setPublicMember,
  listTenantRepos as listRepos,
  listTenantTeams as teams,
  pullTenantFeed as pull,
  putTenantAccess as putAccess,
  putAccessByAdmin,
  putTenantAccessByProgram as putAccessByProgram,
  putBaseByAdmin,
  putMemberByAdmin,
  nameTenantOwner as nameOwner,
  noteTenantRestore as noteRestore,
  tellTenantOwners as tellOwners,
  putTenantBase as putBase,
  deleteTenantAgentAll as deleteAgentAll,
  getTenantEverywhere as getEverywhere,
  getTenantLosing as getLosing,
  putTenantMember as putMember,
  putTenantTeam as putTeam,
  putTenantTeamGrant as putTeamGrant,
  putTenantTeamMember as putTeamMember,
  putTenantViewSource as putViewSource,
  receiveTenantViews as receiveViews,
  recordTenantEngine as recordEngine,
  reserveTenantUsage as reserve,
  searchTenantRepos as search,
  settleTenantUsage as settle,
  countTenantImages as countImages,
  tenantAccountsWhich as accountsWhich,
  tenantFeedAgents as feedAgents,
  tenantHome as home,
  tenantAgentsSaid as agentsSaid,
  tenantIncidents as incidents,
  tenantListing as listing,
  tenantSpend as spend,
  tenantSpent as spent,
  tenantGiven as given,
  tenantListingRows as listingRows,
  tenantAskedFor as askedFor,
  tenantAskedByMe as askedByMe,
  tenantSaidDuring as saidDuring,
  tenantTellGoals as tellGoals,
  tenantFeedAgentsNow as feedAgentsNow,
  tenantFeedEvents as feedEvents,
  tenantFeedHead as head,
  tenantStanding as agentStanding,
  tenantMadeBy as madeBy,
  tenantAgentKeyUses as agentKeyUses,
  tenantKeysBy as keysBy,
  tenantAgentKeys as agentKeys,
  tenantAgentWithin as agentWithin,
  tenantKeyGrant as keyGrant,
  tenantKeySaver as keySaver,
  tenantNoteAgentKeys as noteAgentKeys,
  tenantKeyStanding as keyStanding,
  tenantAccountKeyStanding as accountKeyStanding,
  tenantAdmitAccountKeys as admitAccountKeys,
  tenantNameAgentKeys as nameAgentKeys,
  tenantCountRepoKeys as countRepoKeys,
  tenantKeyNames as keyNames,
  accountKeys,
  tenantMembersWhich as membersWhich,
  listTenantTeamsBySlug as teamsBySlug,
  tenantTeamsWhich as teamsWhich,
  tenantStartable as startable,
  tenantApprovers as approvers,
  tenantAssignable as assignable,
  expandTenantTeams as expandTeams,
  tenantPeople as people,
  tenantPeopleByRole as peopleByRole,
  tenantUsers as users,
  tenantAgentRepos as agentRepos,
  tenantAgentWrites as agentWrites,
  tenantStopLeft as stopLeft,
  tenantRecordMessages as recordMessages,
  keepTenantAnswer as keepAnswer,
  tenantAgentTimeline as agentTimeline,
  tenantAgentActivity as agentActivity,
  sayTenantStatus as sayStatus,
  getTenantStatus as status,
  newestTenantStatus as newestStatus,
  publicWorkOfAgent as publicWork,
  changeTenantUserStatus as changeUserStatus,
  clearTenantUserStatus as clearUserStatus,
  isInsideForStatus as insideForStatus,
  listTenantStatuses as statuses,
  shownTenantStatuses as shownStatuses,
  removeTenantStatus as removeStatus,
  removeTenantStatusFrom as removeStatusFrom,
  latestTenantStatuses as latestStatuses,
  statusSinceOfAgent as statusSince,
  statusesAroundAgent as statusesAround,
  statusesBesideAgent as statusesBeside,
  answersOwed,
  waitingOfAgent as waiting,
  closeQuestions,
  tenantWaitsForKey as waitsForKey,
  tenantReposByName as reposByName,
  shownTenantRepos as shownRepos,
  tenantAgentsWithRole as withRole,
  tenantReviews as reviews,
  tenantRole as role,
  tenantRoles as roles,
  tenantMentioned as mentioned,
  bulkTenantAccess as bulkAccess,
  giveTenantNamed as giveNamed,
  setWritersBring,
  writersBring,
  baseOnly,
  tenantReceivedInvitations as receivedInvitations,
  tenantViewSources as viewSources,
  tenantViewNeeds as viewNeeds,
  tenantHeld as held,
  unlistTenantRepo as unlist,
  keepTenantAudit as audit,
  listTenantAudit as auditLog,
  listTenantRefused as refused,
  replayTenantRefused as replay,
};

export type { TenantTimelineAsk as TimelineAsk };
