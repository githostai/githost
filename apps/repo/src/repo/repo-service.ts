// The repo aspect's service route (RepoService, no Domain entered until the repository exists):
// `POST /repos`, a new repository. A create spans D1 and the Repo DO, so the directory row says how
// far it got (packages/directory repos.ts): the claim makes it `pending`, invisible to reads, and
// settling makes it `ready` once the DO is constructed. The payer's slot is reserved between the
// two and settled by construction's own queued message (packs/settle), so neither the count nor the
// row is lost if this request dies: the reservation expires, and the sweep finishes the row.
//
// A template (`template`) is asked before the claim, as the caller: what refuses it leaves nothing
// behind. Its files come after, by the new repository's own queue (templates-ops.ts).
//
// Bound: 5 subrequests (the template's loan, D1 claim, Tenant reserve, RepoDomain construct, D1 settle),
// 4 without a template. A refusal makes
// fewer: a taken name reads what holds it and asks the owner's Tenant whether the caller may create there (3), and a
// program's start asks that whether its press made it (4); a
// refused reservation releases the claim (3).
import {
  getAuthClaims,
  importIssuerKeys,
  type OpenedClaims,
  requireService,
} from "@githost/lib/claims";
import * as Audit from "@githost/lib/audit";
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";
import { isPathEnd, type Routing } from "@githost/lib/routing";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import { Conflict, type Reads, type Writer } from "@githost/directory/d1";
import {
  claimRepo,
  releaseRepo,
  settleRepo,
  takenRepo,
} from "@githost/directory/repos";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import type { Env } from "../cloudflare.ts";
import { routeReleasesService } from "../releases/releases-service.ts";
import {
  isImagesServicePath,
  routeImagesService,
} from "../images/images-service.ts";
import { routeUploadsService } from "../commits/commits-service.ts";
import { storageKey } from "../git/git-fetch.ts";
import type * as Acts from "../acts/acts.ts";
import type * as Templates from "../templates/templates.ts";
import { actOfMaker } from "./can.ts";
import { mintRepoSeal } from "./mint.ts";
import { templatesPort } from "./ports.ts";
import { programCause, programPerson } from "./program.ts";
import { parseCreate } from "./repo-messages.ts";
import { validName } from "./repo-ops.ts";
import type * as Repo from "./repo.ts";
import type * as Tenant from "./tenant-port.ts";
import {
  OWN_MAKING,
  makingUnder,
  requireCreateRepository,
  type Making,
} from "./creator.ts";
import { overLimit } from "./over-limit.ts";

/** A front creating for its caller, on the caller's seal: under the caller's own account. */
const CREATE = { iss: ["api", "mcp", "web"], purpose: "create" } as const;
/** The acceptance battery's administrator, through api: under any owner (the built-in org, id 1). */
const ACCEPTANCE = { iss: ["api"], purpose: "acceptance" } as const;
/** A site administrator, whom api has asked auth about: under any owner. */
const ADMIN = { iss: ["api"], purpose: "admin" } as const;

const json = (body: unknown, status: number): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/**
 * `/repos` in repo's service scope; `/repos/:repoId/images…` is the images aspect's, and
 * `/repos/:repoId/releases/…` the releases aspect's.
 */
async function routeReposService(
  routing: Routing<Env>,
  tenant: Tenant.Port,
  directory: Reads,
): Promise<Response> {
  if (!isPathEnd(routing.path))
    return /^\/repos\/\d+\/uploads$/.test(routing.url.pathname)
      ? await routeUploadsService(routing)
      : isImagesServicePath(routing.url.pathname)
        ? await routeImagesService(routing)
        : await routeReleasesService(routing);
  if (routing.request.method !== "POST")
    throw new HttpError({
      status: 405,
      type: "method",
      message: "Method not allowed",
    });
  return await postRepos(routing, tenant, directory);
}

/**
 * How the caller makes a repository under its `ownerId` (creator.ts): the acceptance administrator and a
 * site administrator may under anyone, who then owns it as if they'd made it; whom or what the owner's Tenant checks, it checks as it reserves the slot, in the
 * same call.
 */
function makingOf(
  opened: OpenedClaims | undefined,
  { ownerId, visibility }: ReturnType<typeof parseCreate>,
  body: unknown,
): Making {
  // A program's start, for the person who pressed it: under their own account, or where the owner's Tenant
  // says they may, as by hand.
  const person = programPerson(opened);
  if (person !== undefined) {
    const said =
      typeof body === "object" && body !== null && "cause" in body
        ? body.cause
        : undefined;
    const cause = programCause(said, person);
    return person === ownerId
      ? { ...OWN_MAKING, cause }
      : { ...OWN_MAKING, creator: person, cause };
  }
  if (
    opened?.claims.kind === "service" &&
    opened.claims.purpose === ACCEPTANCE.purpose
  ) {
    requireService(opened, ACCEPTANCE);
    return { ...OWN_MAKING, cause: Audit.causeOf(opened.claims) };
  }
  if (
    opened?.claims.kind === "service" &&
    opened.claims.purpose === ADMIN.purpose
  ) {
    const { acting } = requireService(opened, ADMIN);
    if (acting.kind !== "for")
      throw new HttpError({
        status: 403,
        type: "service-refused",
        message: "An administrator's restore acts for the administrator",
      });
    const cause = Audit.causeOf(opened.claims, true);
    return { ...OWN_MAKING, cause, restorer: acting.id };
  }
  const claims = requireService(opened, CREATE);
  const acting = claims.acting;
  if (
    acting.kind !== "on" ||
    (acting.claims.kind !== "user" && acting.claims.kind !== "agent")
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "A repository is created by a person or an agent",
    });
  requireCreateRepository(acting.claims.token);
  return makingUnder(
    acting.claims,
    ownerId,
    visibility === "private" ? "private" : "open",
  );
}

async function postRepos(
  routing: Routing<Env>,
  tenant: Tenant.Port,
  directory: Reads,
): Promise<Response> {
  const { env, request } = routing;
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(request, { keys, self: "repo" });
  const body: unknown = await readJson(request);
  const create = parseCreate(body);
  const making = makingOf(opened, create, body);
  if (!validName(create.name))
    throw new HttpError({
      status: 422,
      type: "validation",
      message:
        "name: a repository's name is 1 to 100 letters, digits, '.', '-' or '_'",
    });

  const template =
    create.template === undefined
      ? undefined
      : await templateFor(env, opened, create.template);

  const claim = await claimAndReserve(directory, tenant, {
    ownerId: create.ownerId,
    name: create.name,
    making,
    act:
      programPerson(opened) === undefined
        ? undefined
        : { id: making.cause.act, env },
  });
  if (claim instanceof Response) return claim;
  const { repoId, tenantId, reservationId, writer: w } = claim;

  // From here the claim stands: a construct that fails leaves the row pending for the sweep, and
  // the reservation expires by itself.
  await constructRepo(env, repoId, {
    repoId,
    ownerId: create.ownerId,
    tenantId,
    name: create.name,
    visibility: create.visibility,
    description: create.description,
    homepage: create.homepage,
    settings: create.settings,
    reservationId,
    makers: making.makers,
    cause: making.cause,
    restorer: making.restorer,
    ...template,
  });
  await settleRepo(w, repoId);
  const created: Repo.Created = {
    repoId,
    name: create.name,
    owner: { id: create.ownerId },
  };
  return json(created, 201);
}

/**
 * The template's part of construction: what it lends its caller now (1 subrequest), a refusal
 * thrown. The new repository's default branch is the template's, as on GitHub.
 */
async function templateFor(
  env: Env,
  opened: OpenedClaims | undefined,
  ask: Templates.Ask,
): Promise<{
  readonly template: Templates.Init;
  readonly defaultBranch: string;
  readonly act: Acts.Def;
}> {
  const { acting } = requireService(opened, CREATE);
  if (
    acting.kind !== "on" ||
    (acting.claims.kind !== "user" && acting.claims.kind !== "agent")
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "A repository is started from a template by a person or an agent",
    });
  const lent = await templatesPort(env).lend(ask.id, {
    everyBranch: ask.everyBranch,
    caller: acting.claims,
    reader: null,
    heads: null,
  });
  return {
    template: {
      source: ask.id,
      name: ask.name,
      everyBranch: ask.everyBranch,
      heads: lent.heads,
      reader: lent.reader,
    },
    defaultBranch: lent.defaultBranch,
    act: actOfMaker(acting.claims),
  };
}

/** What claimAndReserve answers: the claimed id, its payer, the slot's reservation, and the writer. */
interface Claimed {
  readonly repoId: number;
  readonly tenantId: number;
  readonly reservationId: string;
  readonly writer: Writer;
}

/** Who claims what: the owner, the name, and how it's made (makingOf). */
interface ClaimRequest {
  readonly ownerId: number;
  readonly name: string;
  readonly making: Making;
  /** A program's start: the press it follows from, which may have made the repository that has the name. */
  readonly act?: { readonly id: string; readonly env: Env } | undefined;
}

/**
 * D1 claims the name (pending), then the payer's Tenant reserves the slot; a refused reservation
 * releases the claim. 2 subrequests (3 on a refusal). A taken name answers the Response to send:
 * it reads what holds it, and asks the payer's Tenant whether the caller may create there (3).
 */
async function claimAndReserve(
  r: Reads,
  tenant: Tenant.Port,
  create: ClaimRequest,
): Promise<Claimed | Response> {
  const w: Writer = { reads: r, expected: DIRECTORY_MIGRATIONS };
  let claimed: Awaited<ReturnType<typeof claimRepo>>;
  try {
    claimed = await claimRepo(w, {
      ownerId: create.ownerId,
      name: create.name,
    });
  } catch (error) {
    if (!(error instanceof Conflict)) throw error;
    return await nameTaken(r, tenant, create);
  }
  if ("error" in claimed)
    throw claimed.error === "no owner"
      ? new HttpError({
          status: 404,
          type: "not-found",
          message: "No such owner",
        })
      : new HttpError({
          status: 403,
          type: "over-limit",
          message: "The owner has as many repositories as its plan allows",
        });

  const { id: repoId, tenant: tenantId, moved } = claimed;
  const { agent } = create.making;
  let reserved: Tenant.Reserved;
  try {
    reserved = await tenant.reserve(tenantId, {
      repoId,
      bytes: 0,
      use: "push",
      repo: true,
      restored: create.making.restorer !== undefined ? true : undefined,
      creator: create.making.creator,
      agent: agent === undefined ? undefined : { ...agent, moved },
    });
  } catch (error) {
    await releaseRepo(w, repoId);
    throw error;
  }
  if (!reserved.ok) {
    await releaseRepo(w, repoId);
    throw overLimit(reserved);
  }

  return {
    repoId,
    tenantId,
    reservationId: reserved.reservationId,
    writer: w,
  };
}

/** Construct repository `repoId`'s RepoDomain with `body` (Messages.parseConstruct reads it). 1 subrequest. */
async function constructRepo(
  env: Env,
  repoId: number,
  body: Record<string, unknown>,
): Promise<void> {
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "construct", anonymous: true },
    rid: crypto.randomUUID(),
  });
  const made = await env.RepoDomain.getByName(storageKey(repoId)).fetch(
    "https://repo/",
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );
  if (!made.ok) throw await fromHttpErrorResponse(made);
}

/** Whether act `act` made repository `repoId`, as its own audit log says. 1 subrequest. */
async function madeByAct(
  env: Env,
  repoId: number,
  act: string,
): Promise<boolean> {
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "construct", anonymous: true },
    rid: crypto.randomUUID(),
  });
  const answer = await env.RepoDomain.getByName(storageKey(repoId)).fetch(
    "https://repo/made?" + String(new URLSearchParams({ act })),
    { headers: { Authorization: "Bearer " + token } },
  );
  if (answer.status === 404) return false;
  if (!answer.ok) throw await fromHttpErrorResponse(answer);
  return (await answer.json<{ readonly made: boolean }>()).made;
}

/**
 * The claim found the name taken: 409 with when it can be restored if a deleted repository holds
 * it, else 422 as GitHub answers, to whoever may create there; anyone else is refused as for any name. One
 * subrequest; another to ask the owner's Tenant about anyone but the owner, and another for a program's start,
 * which is answered the one it made.
 */
async function nameTaken(
  r: Reads,
  tenant: Tenant.Port,
  { ownerId, name, act, making }: ClaimRequest,
): Promise<Response> {
  const taken = await takenRepo(r, ownerId, name);
  // Refused as they'd be for any other name, before anything is said of this one.
  if (
    taken !== undefined &&
    (making.creator !== undefined || making.agent !== undefined)
  )
    await tenant.reserve(taken.tenant, {
      repoId: taken.id,
      bytes: 0,
      use: "push",
      judge: true,
      creator: making.creator,
      agent: making.agent,
    });
  if (act !== undefined && taken?.state === "pending")
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message: "A repository by that name is still being made",
    });
  // Asked again, its answer lost: the one that same press made, and never another, whoever made it and when.
  if (
    act !== undefined &&
    taken?.state === "ready" &&
    (await madeByAct(act.env, taken.id, act.id))
  ) {
    const created: Repo.Created = {
      repoId: taken.id,
      name,
      owner: { id: ownerId },
    };
    return json(created, 201);
  }
  if (taken?.state === "deleted")
    return json(
      {
        type: "restorable",
        message:
          "A deleted repository holds this name: restore or purge it first",
        restorable_until: new Date(taken.at + RESTORE_WINDOW_MS).toISOString(),
      },
      409,
    );
  throw new HttpError({
    status: 422,
    type: "validation",
    message: "Repository creation failed.",
    errors: [
      {
        resource: "Repository",
        field: "name",
        code: "custom",
        message: "name already exists on this account",
      },
    ],
  });
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "Body is not JSON",
    });
  }
}

export { claimAndReserve, constructRepo, readJson, routeReposService };
