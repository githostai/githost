// RepoService's part of the lfs aspect (backend-service), for git-lfs through the git Worker, and for a
// surface showing a file: a
// repository by its name, as git's own calls are (git-service.ts), its RepoDomain's decision, and then
// each file's address signed here. Signing is local, so a batch makes three calls whatever it names.
//
// Where the instance has no keys for R2 (a development machine, or one that hasn't set them up),
// nothing can be signed, and the bytes pass through here instead: R2 checks an upload's SHA-256 as it
// stores it, and refuses anything else.
import {
  type Acting as ClaimsActing,
  getAuthClaims,
  importIssuerKeys,
} from "@githost/lib/claims";
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";
import {
  directR2,
  presignGet,
  presignPut,
  type DirectR2,
} from "@githost/lib/presign";
import type { Reads } from "@githost/directory/d1";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { storageKey } from "../git/git-fetch.ts";
import { missing } from "../git/git-service.ts";
import { readBody } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import type { Refused, RepoName } from "../packs/packs.ts";
import { resolve, unlessUnseen } from "../repo/unseen.ts";
import { matchRoute } from "../route-guard.ts";
import { whileStopped } from "../while-stopped.ts";
import { requireCaller } from "./lfs-caller.ts";
import {
  parseBatch,
  parseRepo,
  parseThrough,
  parseVerify,
  repoOf,
} from "./lfs-parse.ts";
import { LFS_SERVICE_ROUTES } from "./lfs-routes.ts";
import type * as Lfs from "./lfs.ts";
import { DOWNLOAD_SECONDS, UPLOAD_SECONDS } from "./lfs.ts";

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });

/** Who is asking, by a claim checked before the name is looked up. */
async function callerOf(
  env: Env,
  request: Request,
  push: boolean,
): Promise<ClaimsActing> {
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(request, {
    keys,
    self: "repo",
    whileStopped,
  });
  return requireCaller(opened, push).acting;
}

/** `/lfs/…` in repo's service scope. */
async function routeLfsService(
  routing: Routing<Env>,
  directory: Reads,
): Promise<Response> {
  const { env, request, url } = routing;
  const { route } = matchRoute(
    LFS_SERVICE_ROUTES,
    request.method,
    url.pathname,
  );
  /** RepoDomain's answer at `path`, on the caller's claim, or its refusal of them. */
  const ask = async <T>(
    push: boolean,
    name: RepoName,
    path: string,
    body: unknown,
  ): Promise<T | Refused> => {
    const caller = await callerOf(env, request, push);
    const repo = await resolve(directory, name);
    const res = await unlessUnseen(env, caller, repo, ({ id }) =>
      env.RepoDomain.getByName(storageKey(id)).fetch("https://repo" + path, {
        method: "POST",
        headers: {
          Authorization: request.headers.get("Authorization") ?? "",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }),
    );
    if (res === undefined) return missing(caller);
    if (!res.ok) throw await fromHttpErrorResponse(res);
    return await res.json<T | Refused>();
  };
  switch (route.method + " " + route.path) {
    case "POST /lfs/batch": {
      const body = await readBody(request);
      const batch = parseBatch(body);
      const answer = await ask<Lfs.Batched>(
        batch.operation === "upload",
        parseRepo(body),
        "/lfs/batch",
        batch,
      );
      return json(
        "files" in answer
          ? { ...answer, files: await told(env, answer.files) }
          : answer,
      );
    }
    case "POST /lfs/verify": {
      const body = await readBody(request);
      return json(
        await ask<Lfs.Verified>(
          true,
          parseRepo(body),
          "/lfs/verify",
          parseVerify(body),
        ),
      );
    }
    case "GET /lfs/file": {
      const { repo, file } = fileOf(url);
      const place = await ask<Lfs.Place>(false, repo, "/lfs/read", file);
      return "refused" in place ? json(place) : await stream(env, place);
    }
    case "PUT /lfs/file": {
      const { repo, file } = fileOf(url);
      const place = await ask<Lfs.Place>(true, repo, "/lfs/write", file);
      if ("refused" in place) return json(place);
      await store(env, request, file.oid, place);
      return json({ stored: true });
    }
    default:
      throw new HttpError({
        status: 501,
        type: "not-implemented",
        message: route.method + " " + route.path + " has no handler",
      });
  }
}

function fileOf(url: URL): {
  readonly repo: RepoName;
  readonly file: Lfs.Through;
} {
  const q = url.searchParams;
  return {
    repo: repoOf(q.get("owner"), q.get("name")),
    file: parseThrough({
      oid: q.get("oid"),
      ref: q.get("ref") ?? undefined,
    }),
  };
}

/** Each file with its address: signed in R2 where this instance can, else githost's own. */
function told(
  env: Env,
  files: readonly Lfs.Answer[],
): Promise<readonly Lfs.Told[]> {
  const r2 = directR2(env);
  const at = new Date();
  return Promise.all(
    files.map(async (file): Promise<Lfs.Told> => {
      switch (file.is) {
        case "here": {
          const { key, ...rest } = file;
          return { ...rest, from: await from(r2, key, at) };
        }
        case "wanted": {
          const { key, ...rest } = file;
          return { ...rest, to: await to(r2, key, file, at) };
        }
        default:
          return file;
      }
    }),
  );
}

async function from(
  r2: DirectR2 | undefined,
  key: string,
  at: Date,
): Promise<Lfs.Address> {
  if (r2 === undefined) return "through";
  return {
    url: await presignGet(r2, key, at, DOWNLOAD_SECONDS, {
      contentType: "application/octet-stream",
      contentDisposition: "attachment",
    }),
    headers: {},
    seconds: DOWNLOAD_SECONDS,
  };
}

async function to(
  r2: DirectR2 | undefined,
  key: string,
  file: Lfs.Asked,
  at: Date,
): Promise<Lfs.Address> {
  if (r2 === undefined) return "through";
  const signed = await presignPut(
    r2,
    key,
    file.bytes,
    file.oid,
    at,
    UPLOAD_SECONDS,
  );
  return { ...signed, seconds: UPLOAD_SECONDS };
}

async function stream(env: Env, place: Lfs.Place): Promise<Response> {
  const object = await env.packs.get(place.key);
  if (object === null)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "This file isn't on githost",
    });
  return new Response(object.body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(object.size),
    },
  });
}

/** What R2 says of bytes whose SHA-256 isn't the one they were sent with. */
const isMismatch = (error: unknown): boolean =>
  error instanceof Error && /checksum|sha-?256|digest/i.test(error.message);

/** The request's bytes written at `place`: exactly its length, and R2 holds them to their SHA-256. */
async function store(
  env: Env,
  request: Request,
  oid: string,
  place: Lfs.Place,
): Promise<void> {
  if (
    request.body === null ||
    request.headers.get("Content-Length") !== String(place.bytes)
  )
    return Parse.contract(
      "the body must be the file's " + String(place.bytes) + " bytes",
    );
  const { readable, writable } = new FixedLengthStream(place.bytes);
  const piped = request.body.pipeTo(writable).then(
    () => true,
    () => false,
  );
  try {
    await env.packs.put(place.key, readable, { sha256: oid });
  } catch (error) {
    if (!(await piped) || isMismatch(error))
      return Parse.contract("the body isn't the file it's sent as");
    throw error;
  }
}

export { routeLfsService };
