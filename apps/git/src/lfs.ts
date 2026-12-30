// git-lfs's API (https://github.com/git-lfs/git-lfs/tree/main/docs/api), beside git's own paths under
// `<repository>.git/info/lfs/`. git-lfs asks for a batch of files, is answered with an address to send
// each to or read it from, and says so once it has sent one. Who's asking, and what they may do, is
// settled as for git itself (serve.ts identify, retrying): the same credentials, limits and refusals.
//
// The bytes go between the client and R2 at addresses repo signs. Where this instance can't sign one,
// they pass through here, at `objects/<oid>`.
//
// Every answer is JSON, a refusal's too: git-lfs prints its `message`, and nothing of any other body.
import { failureLine } from "@githost/lib/failure-line";
import { formatBytes } from "@githost/lib/plan-config";
import type * as LfsClient from "@githost/repo/lfs-client";
import type * as Lfs from "@githost/repo/lfs";
import type { Refused, RepoName } from "@githost/repo/packs";
import {
  challenge,
  failedResponse,
  type GitDeps,
  identify,
  noteCaller,
  readBounded,
  refusedResponse,
  requestBody,
  retrying,
  tooMany,
} from "./serve.ts";
import { WireError } from "./wire/wire.ts";

/** What git-lfs is answered through: repo's lfs client, or a test's. */
type LfsCalls = Pick<typeof LfsClient, "batch" | "verify" | "read" | "write">;

const TYPE = "application/vnd.git-lfs+json";

const PATH =
  /^\/([^/]+)\/([^/]+?)(?:\.git)?\/info\/lfs\/(locks(?:\/.*)?|objects\/(?:batch|verify|[0-9a-f]{64}))$/;

/** The most a batch's body may be: far over what the files of the largest one take. */
const MAX_BODY = 1 << 20;

const NO_LOCKS =
  "githost doesn't lock files kept in Git LFS. Pushing and cloning work without it.";
/** One file's refusals end without a period: git-lfs prints a colon and the code after them. */
const MISSING =
  "This file isn't on githost. Whoever has it can send it with git lfs push --all";

const COMING =
  "githost is still bringing this file from GitHub. Try again in a few minutes with git lfs pull";

const REMOVED =
  "An administrator of the repository removed this file's contents";

/** Whether `url` is one of git-lfs's: anything beside a repository under `info/lfs/`. */
const isLfsPath = (url: URL): boolean =>
  /^\/[^/]+(?:\/[^/]+)?\/info\/lfs\/./.test(url.pathname);

function json(status: number, body: unknown, headers?: HeadersInit): Response {
  const all = new Headers(headers);
  all.set("content-type", TYPE);
  all.set("cache-control", "no-store");
  return new Response(JSON.stringify(body), { status, headers: all });
}

const refuse = (status: number, message: string): Response =>
  json(status, { message });

/** One of git's own refusals, whose words are its whole body, as git-lfs reads one. */
async function asLfs(response: Response): Promise<Response> {
  const message = (await response.text()).trim();
  return json(response.status, { message }, response.headers);
}

interface Place {
  readonly repo: RepoName;
  readonly rest: string;
}

function placeOf(url: URL): Place | undefined {
  const [, owner, name, rest] = PATH.exec(url.pathname) ?? [];
  if (owner === undefined || name === undefined || rest === undefined)
    return undefined;
  try {
    return {
      repo: {
        owner: decodeURIComponent(owner),
        name: decodeURIComponent(name),
      },
      rest,
    };
  } catch {
    return undefined;
  }
}

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null;

/** One `{oid, size}` as git-lfs sends it; undefined for anything else. */
function askedOf(v: unknown): Lfs.Asked | undefined {
  if (!isRecord(v)) return undefined;
  const { oid, size } = v;
  return typeof oid === "string" &&
    /^[0-9a-f]{64}$/.test(oid) &&
    typeof size === "number" &&
    Number.isSafeInteger(size) &&
    size >= 0
    ? { oid, bytes: size }
    : undefined;
}

/** A batch as git-lfs sends it, or why it can't be answered. */
function batchOf(body: unknown): Lfs.Batch | string {
  if (!isRecord(body)) return "The request isn't a Git LFS batch.";
  const { operation, objects, ref, hash_algo: hash } = body;
  if (operation !== "upload" && operation !== "download")
    return "githost takes the operations upload and download.";
  if (hash !== undefined && hash !== "sha256")
    return "githost names files kept in Git LFS by their SHA-256.";
  if (!Array.isArray(objects)) return "The request names no objects.";
  const files = objects.map(askedOf);
  return files.every((f) => f !== undefined)
    ? {
        operation,
        files,
        ref:
          isRecord(ref) && typeof ref["name"] === "string"
            ? ref["name"]
            : undefined,
      }
    : "Each object needs its SHA-256 as oid, and its size.";
}

/** Handle one git-lfs request. `rid` names it in logs and claims. */
async function serveLfs(
  req: Request,
  deps: GitDeps,
  lfs: LfsCalls,
  rid: string,
): Promise<Response> {
  try {
    return await answer(req, deps, lfs, rid);
  } catch (e) {
    const failed = failedResponse(e);
    if (failed.status >= 500)
      console.error(failureLine(`git-lfs failed (${rid})`, e));
    return await asLfs(failed);
  } finally {
    if (!req.bodyUsed) await req.body?.cancel();
  }
}

async function answer(
  req: Request,
  deps: GitDeps,
  lfs: LfsCalls,
  rid: string,
): Promise<Response> {
  const url = new URL(req.url);
  const place = placeOf(url);
  if (place === undefined) return refuse(404, "Not found");
  const { repo, rest } = place;
  // A 404 has git-lfs push without locks, and say nothing of them.
  if (rest.startsWith("locks")) return refuse(404, NO_LOCKS);
  const what = rest.slice("objects/".length);
  const methods =
    what === "batch" || what === "verify" ? ["POST"] : ["GET", "PUT"];
  if (!methods.includes(req.method)) return refuse(405, "Method not allowed");

  let body: unknown;
  if (req.method === "POST")
    try {
      body = JSON.parse(
        new TextDecoder().decode(await readBounded(requestBody(req), MAX_BODY)),
      );
    } catch (e) {
      if (e instanceof WireError)
        return refuse(413, "Name fewer files in one batch.");
      if (e instanceof SyntaxError) return refuse(400, "The body isn't JSON.");
      throw e;
    }
  const batch = what === "batch" ? batchOf(body) : undefined;
  if (typeof batch === "string") return refuse(422, batch);
  const push =
    batch === undefined ? req.method !== "GET" : batch.operation === "upload";

  // Sending is always someone's: a signed-out client is asked who it is before anything else, as a push is.
  if (push && req.headers.get("authorization") === null)
    return await asLfs(challenge());
  // git-lfs says of every file it sends that it arrived: a push of 5,000 would spend its account's hour.
  const caller = await identify(
    req,
    deps,
    rid,
    batch !== undefined,
    what !== "verify",
  );
  if (caller instanceof Response) return await asLfs(caller);
  if ("limited" in caller)
    return await asLfs(tooMany(caller.retryAfter, caller.message));
  noteCaller(req, caller);

  const call = retrying(deps, caller, push ? "push" : "fetch", rid);
  /** `ask` on the caller's claim, or repo's refusal of them as git's. Asked again only where nothing was sent. */
  const asked = async <T extends object>(
    ask: (access: {
      readonly RepoService: GitDeps["repo"];
      readonly claim: string;
    }) => Promise<T | Refused>,
    again = true,
  ): Promise<T | Response> => {
    const isRefused = (v: T | Refused): v is Refused => "refused" in v;
    const said = await call(
      (claim) => ask({ RepoService: deps.repo, claim }),
      isRefused,
      () => again,
    );
    return isRefused(said) ? await asLfs(refusedResponse(said, caller)) : said;
  };
  const here = `${url.origin}/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}.git/info/lfs/objects/`;

  if (batch !== undefined) {
    const told = await asked((access) => lfs.batch(access, repo, batch));
    if (told instanceof Response) return told;
    if ("overLimit" in told) return refuse(403, told.overLimit);
    return json(200, {
      transfer: "basic",
      hash_algo: "sha256",
      objects: told.files.map((file) => objectOf(file, told.most, batch, here)),
    });
  }
  const ref = url.searchParams.get("ref") ?? undefined;
  if (what === "verify") {
    const file = askedOf(body);
    if (file === undefined)
      return refuse(422, "A file needs its SHA-256 as oid, and its size.");
    const said = await asked((access) =>
      lfs.verify(access, repo, { ...file, ref }),
    );
    if (said instanceof Response) return said;
    return said.here ? json(200, {}) : refuse(422, said.message);
  }
  if (req.method === "GET") {
    const file = await asked((access) => lfs.read(access, repo, { oid: what }));
    return file instanceof Response
      ? file
      : new Response(file.body, {
          headers: {
            "content-type": "application/octet-stream",
            "content-length": file.length,
            "cache-control": "private, no-store",
            "content-disposition": "attachment",
            "x-content-type-options": "nosniff",
          },
        });
  }
  const length = req.headers.get("content-length");
  if (req.body === null || length === null)
    return refuse(411, "Content-Length is required");
  const stored = await asked(
    (access) =>
      lfs.write(access, repo, { oid: what, ref }, requestBody(req), length),
    false,
  );
  return stored instanceof Response ? stored : json(200, {});
}

/** What git-lfs is told of one file: what to do with it, or why nothing can be. */
function objectOf(
  file: Lfs.Told,
  most: number,
  batch: Lfs.Batch,
  here: string,
): object {
  const { oid, bytes: size } = file;
  const query =
    batch.ref === undefined ? "" : "?ref=" + encodeURIComponent(batch.ref);
  const action = (address: Lfs.Address, through: string): object =>
    address === "through"
      ? { href: through }
      : {
          href: address.url,
          header: address.headers,
          expires_in: address.seconds,
        };
  const error = (code: number, message: string): object => ({
    oid,
    size,
    error: { code, message },
  });
  switch (file.is) {
    case "here":
      // Nothing to do for an upload: git-lfs takes no action as "already there".
      return batch.operation === "upload"
        ? { oid, size }
        : { oid, size, actions: { download: action(file.from, here + oid) } };
    case "wanted":
      return {
        oid,
        size,
        // githost's own, which git-lfs passes over: githost-runner doesn't put back what an administrator removed.
        ...(file.removed === undefined ? {} : { removed: true }),
        actions: {
          upload: action(file.to, here + oid + query),
          verify: { href: here + "verify" + query },
        },
      };
    case "missing":
      return error(
        404,
        file.coming === true
          ? COMING
          : file.removed === undefined
            ? MISSING
            : REMOVED,
      );
    case "too-large":
      return error(
        422,
        `This file is over ${formatBytes(most)}, the most one file may be on githost`,
      );
    case "other-size":
      return error(
        422,
        `This file is ${String(file.held)} bytes on githost, and its pointer says ${String(size)}`,
      );
  }
}

export type { LfsCalls };
export { isLfsPath, serveLfs };
