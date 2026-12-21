// A repository's export (docs/selfhost/data.md), as scripts/data.ts calls it. Each route is the caller
// (CALLER_CALLS) and one RepoService call on S(api, export) acting on the caller's seal
// (@githost/repo/export-client); RepoService and the Repo object do the rest, and an object's bytes stream through
// without api holding them. The repository's admins only.
//
//   POST   /api/repos/:r/export                              → 201 manifest
//   GET    /api/repos/:r/export/:id                          → manifest
//   GET    /api/repos/:r/export/:id/tables/:table?after=n    → {columns, rows, next}
//   GET    /api/repos/:r/export/:id/objects?prefix=i&cursor= → {objects: [{path, size}], cursor}
//   GET    /api/repos/:r/export/:id/object?path=             → the bytes
//   GET    /api/repos/:r/export/:id/collaborators?after=n    → {collaborators, unnamed, next}
//   GET    /api/repos/:r/export/:id/teams?after=n            → {teams, next}
//   GET    /api/repos/:r/export/:id/shut-out?after=n         → {agents, unnamed, next}
//   GET    /api/repos/:r/export/:id/invitations?after=n      → {invitations, unnamed, next}
//   GET    /api/repos/:r/export/:id/makers                   → {agents, unnamed}
//   DELETE /api/repos/:r/export/:id                          → 204
//
// Each JSON answer carries `Content-Digest: sha-256=:…:` (RFC 9530) and `Cache-Control: no-transform`,
// so the edge sends the very bytes digested. data.ts checks it before it parses a page and fetches
// again once on a mismatch: what's saved rests on what arrived, not on every hop between
// (a page once arrived its full length and not JSON, 2026-12-17).
// An object's bytes stream through unbuffered, as before.
//
// The last five reads are the owner's Tenant's, not the snapshot's: who has access lives there, so
// they answer it as it stands now (grantsPage), by login and slug.
//
// `:r` is `:owner/:repo`. A site administrator goes on S(api, admin) instead (access, below), for any
// repository on the instance.
import { HttpError } from "@githost/lib/http-error";
import {
  batch,
  inOwnTreeQuery,
  namedByIds,
  repoByName,
  restorableRepoByName,
} from "@githost/directory/read";
import * as ExportClient from "@githost/repo/export-client";
import * as TenantClient from "@githost/repo/tenant";
import { serviceClaim } from "../claims/service-claims.ts";
import * as ExportPeople from "./export-people.ts";
import { isSiteAdmin } from "./org-people-ops.ts";
import { json } from "./rest-http.ts";
import {
  callerOf,
  READ_METER,
  WRITE_METER,
  type RestCall,
  type RestCaller,
} from "./rest-ops.ts";

/** Grants on a page: the most the Tenant gives at once. */
const GRANTS_PAGE = 100;

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

const notAllowed = (): HttpError =>
  new HttpError({ status: 405, type: "method", message: "Method Not Allowed" });

/**
 * The caller's access to RepoService's export: 401 for a stranger. A start or an end is a write.
 * A site administrator (auth's word, asked for a person on their own full credential: 1 call)
 * exports any repository on S(api, admin), whose role there they needn't hold, and this door opens
 * the export only. Anyone else goes on their own seal, and the Repo asks for the repository's admins
 * (members:admin).
 */
async function access(call: RestCall): Promise<ExportClient.ExportAccess> {
  const caller = await callerOf(
    call,
    call.request.method === "GET" ? READ_METER : WRITE_METER,
  );
  return {
    RepoService: call.env.RepoService,
    token: (await claimFor(call, caller, "export")).token,
  };
}

/**
 * access()'s token: S(api, admin) for a site administrator (`admin`), else S(api, `purpose`) on the
 * caller's seal.
 */
async function claimFor(
  call: RestCall,
  caller: RestCaller,
  purpose: "export" | "reach",
): Promise<{ readonly token: string; readonly admin: boolean }> {
  const p = caller.principal;
  if (caller.seal === undefined || p === undefined)
    throw new HttpError({
      status: 401,
      type: "requires_authentication",
      message: "Requires authentication",
    });
  const admin = await isSiteAdmin(call, caller, p);
  const token = await serviceClaim(
    call.env.SERVICE_KEYS,
    admin
      ? {
          callee: "repo",
          purpose: "admin",
          acting: { kind: "for", id: p.id },
          rid: caller.rid,
        }
      : {
          callee: "repo",
          purpose,
          acting: { kind: "on", seal: caller.seal },
          rid: caller.rid,
        },
    caller.now,
  );
  return { token, admin };
}

/**
 * A page of who has access: the direct grants by login, or the teams' by
 * slug, with the roles and limits as they're written; or the agents shut out, by login. A retired
 * account's grant is left out. One the directory has no name for is in `unnamed`, so an export can say
 * what it lacks. The repository (1), its owner's Tenant (1), the grantees' names (1).
 */
async function grantsPage(
  call: RestCall,
  owner: string,
  name: string,
  what: "collaborators" | "teams" | "shut-out" | "invitations" | "makers",
): Promise<Response> {
  const after = Number(call.url.searchParams.get("after") ?? "0");
  if (!Number.isSafeInteger(after) || after < 0)
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "after must be a whole number: the last page's next",
    });
  const claim = await claimFor(
    call,
    await callerOf(
      call,
      call.request.method === "GET" ? READ_METER : WRITE_METER,
    ),
    "reach",
  );
  const tenant = {
    TenantDomain: call.env.TenantDomain,
    token: claim.token,
  };
  const directory = call.directory;
  // An administrator's, of one deleted and still restorable too.
  const found = claim.admin
    ? await restorableRepoByName(directory, owner, name)
    : await repoByName(directory, owner, name).then((repo) =>
        repo === undefined ? undefined : { repo, deleted: false },
      );
  if (found === undefined) throw notFound();
  const { repo, deleted } = found;
  const ref = { tenantId: repo.ownerId };
  if (what === "invitations")
    return json(
      await ExportPeople.savedPage(
        call.directory,
        await TenantClient.invitationsWaiting(
          tenant,
          ref,
          repo.id,
          after,
          deleted,
        ),
      ),
    );
  if (what === "makers")
    return json(
      await ExportPeople.savedMakers(
        call.directory,
        await TenantClient.makers(tenant, ref, repo.id, deleted),
      ),
    );
  if (what === "teams") {
    const page = await TenantClient.repoTeams(tenant, ref, repo.id, {
      after,
      limit: GRANTS_PAGE,
      deleted,
    });
    return json({
      teams: page.teams.map((t) => ({ slug: t.slug, role: t.role })),
      next: page.next,
    });
  }
  if (what === "shut-out") {
    const page = await TenantClient.shutOut(tenant, ref, repo.id, {
      after,
      limit: GRANTS_PAGE,
      deleted,
    });
    const named = await namedByIds(directory, page.accountIds);
    const agents: string[] = [];
    const unnamed: number[] = [];
    for (const id of page.accountIds) {
      const who = named.agents.get(id);
      if (who === undefined) unnamed.push(id);
      else if (who.retiredAt === undefined) agents.push(who.login);
    }
    return json({ agents, unnamed, next: page.next });
  }
  const page = await TenantClient.grants(tenant, ref, repo.id, {
    after,
    limit: GRANTS_PAGE,
    deleted,
  });
  // Who gave each agent's row, where an agent of its own tree did (access.giver_root): only those
  // matter to a required review.
  const given = page.grants.flatMap((g): [number, number][] =>
    g.giverRoot === null ? [] : [[g.accountId, g.giverRoot]],
  );
  const [named, [ownTree]] = await Promise.all([
    namedByIds(directory, [
      ...page.grants.map((g) => g.accountId),
      ...given.map(([, root]) => root),
    ]),
    given.length === 0
      ? Promise.resolve([[]] as const)
      : batch(directory, [inOwnTreeQuery(given)] as const),
  ]);
  const own = new Set(
    ownTree.map((t) => `${String(t.agent)}:${String(t.root)}`),
  );
  const collaborators: (TenantClient.Reach.GrantPut & {
    readonly login: string;
    readonly giverRoot: string | null;
  })[] = [];
  const unnamed: number[] = [];
  for (const { accountId, role, refs, paths, giverRoot } of page.grants) {
    const who = named.accounts.get(accountId) ?? named.agents.get(accountId);
    const fromOwnTree =
      giverRoot !== null &&
      own.has(`${String(accountId)}:${String(giverRoot)}`);
    const root = fromOwnTree ? named.agents.get(giverRoot) : undefined;
    // One whose giver has no name would read as a person's, and count as itself: left out, and said,
    // as one with no name of its own is. A retired giver keeps its name.
    if (who === undefined || (fromOwnTree && root === undefined))
      unnamed.push(accountId);
    else if (who.retiredAt === undefined)
      collaborators.push({
        login: who.login,
        role,
        refs,
        paths,
        giverRoot: root?.login ?? null,
      });
  }
  return json({ collaborators, unnamed, next: page.next });
}

/** `res` with its RFC 9530 `Content-Digest`, if it's JSON: its body is a page api built whole. */
async function digested(res: Response): Promise<Response> {
  if (
    res.body === null ||
    !(res.headers.get("Content-Type") ?? "").startsWith("application/json")
  )
    return res;
  const bytes = await res.arrayBuffer();
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const headers = new Headers(res.headers);
  // RFC 9530 digests the content as sent, after any content coding: so the edge mustn't recode it.
  const cc = headers.get("Cache-Control");
  headers.set(
    "Cache-Control",
    cc === null ? "no-transform" : cc + ", no-transform",
  );
  headers.set(
    "Content-Digest",
    "sha-256=:" + btoa(String.fromCharCode(...sum)) + ":",
  );
  return new Response(bytes, { status: res.status, headers });
}

/** A manifest (201 for a start), or 202 for an export still preparing: as the repository answered. */
const answered = (m: ExportClient.Started, ready = 200): Response =>
  json(m, "preparing" in m ? 202 : ready);

/** `rest`: the segments after `export`. */
async function exportRoute(
  call: RestCall,
  owner: string,
  name: string,
  rest: readonly string[],
): Promise<Response> {
  return digested(await answerExport(call, owner, name, rest));
}

async function answerExport(
  call: RestCall,
  owner: string,
  name: string,
  rest: readonly string[],
): Promise<Response> {
  const { method } = call.request;
  const query = call.url.searchParams;
  const [id, what, table] = rest;
  if (id === undefined) {
    if (method !== "POST") throw notAllowed();
    return answered(
      await ExportClient.start(await access(call), owner, name),
      201,
    );
  }
  if (what === undefined) {
    if (method === "GET")
      return answered(
        await ExportClient.manifest(await access(call), owner, name, id),
      );
    if (method === "DELETE") {
      await ExportClient.drop(await access(call), owner, name, id);
      return new Response(null, { status: 204 });
    }
    throw notAllowed();
  }
  if (method !== "GET") throw notAllowed();
  if (what === "tables" && table !== undefined && rest.length === 3)
    return json(
      await ExportClient.page(
        await access(call),
        owner,
        name,
        id,
        table,
        query.get("after") ?? "0",
      ),
    );
  if (rest.length !== 2) throw notFound();
  if (
    what === "collaborators" ||
    what === "teams" ||
    what === "shut-out" ||
    what === "invitations" ||
    what === "makers"
  )
    return await grantsPage(call, owner, name, what);
  if (what === "objects")
    return json(
      await ExportClient.objects(
        await access(call),
        owner,
        name,
        id,
        query.get("prefix") ?? "0",
        query.get("cursor") ?? "",
      ),
    );
  if (what === "object") {
    const res = await ExportClient.object(
      await access(call),
      owner,
      name,
      id,
      query.get("path") ?? "",
    );
    return new Response(res.body, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": res.headers.get("Content-Length") ?? "",
      },
    });
  }
  throw notFound();
}

export { digested, exportRoute };
