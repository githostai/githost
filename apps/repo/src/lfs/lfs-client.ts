// The lfs aspect's typed client (backend-client), over RepoService: each function one subrequest, on
// git's own claim, or for what only reads, a surface's code claim. A refusal is an answer, as git's are (packs.ts Refused); anything
// not 2xx throws its HttpError.
import type {
  ReadableStream,
  Response as WorkersResponse,
} from "@cloudflare/workers-types";
import { fetchDomainStream } from "@githost/lib/domain-fetch-stream";
import { formatAuthorization } from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import type {
  GitAccess,
  Refused,
  RepoName,
  SurfaceAccess,
} from "../packs/packs.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Lfs from "./lfs.ts";

const ORIGIN = "https://repo.local";

async function post<T>(
  access: SurfaceAccess,
  path: string,
  body: unknown,
): Promise<T> {
  const response = await fetchDomainStream(access.RepoService, ORIGIN + path, {
    method: "POST",
    headers: {
      ...formatAuthorization(access.claim),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return await response.json<T>();
}

/** `POST /lfs/batch`: each file's state, and its address. */
const batch = (
  access: SurfaceAccess,
  repo: RepoName,
  asked: Lfs.Batch,
): Promise<Lfs.BatchTold> => post(access, "/lfs/batch", { repo, ...asked });

/** `POST /lfs/verify`: whether a file git-lfs sent is here. */
const verify = (
  access: GitAccess,
  repo: RepoName,
  asked: Lfs.Verify,
): Promise<Lfs.Verified | Refused> =>
  post(access, "/lfs/verify", { repo, ...asked });

function fileUrl(repo: RepoName, file: Lfs.Through): string {
  const url = new URL(ORIGIN + "/lfs/file");
  url.searchParams.set("owner", repo.owner);
  url.searchParams.set("name", repo.name);
  url.searchParams.set("oid", file.oid);
  if (file.ref !== undefined) url.searchParams.set("ref", file.ref);
  return url.toString();
}

const isRefusal = (response: Pick<WorkersResponse, "headers">): boolean =>
  response.headers.get("Content-Type")?.startsWith("application/json") === true;

/** `GET /lfs/file`: a file's bytes with their length, or a refusal. */
async function read(
  access: SurfaceAccess,
  repo: RepoName,
  file: Lfs.Through,
): Promise<
  | {
      readonly body: ReadableStream<Uint8Array> | null;
      readonly length: string;
    }
  | Refused
> {
  const response = await fetchDomainStream(
    access.RepoService,
    fileUrl(repo, file),
    { method: "GET", headers: formatAuthorization(access.claim) },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return isRefusal(response)
    ? await response.json<Refused>()
    : {
        body: response.body,
        length: response.headers.get("Content-Length") ?? "",
      };
}

/** `PUT /lfs/file`: `body`, `length` bytes, stored as the file. */
async function write(
  access: GitAccess,
  repo: RepoName,
  file: Lfs.Through,
  body: ReadableStream<Uint8Array>,
  length: string,
): Promise<{ readonly stored: true } | Refused> {
  const response = await fetchDomainStream(
    access.RepoService,
    fileUrl(repo, file),
    {
      method: "PUT",
      headers: {
        ...formatAuthorization(access.claim),
        "Content-Length": length,
      },
      body,
    },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return await response.json<{ readonly stored: true } | Refused>();
}

/** `DELETE /lfs/files/:oid` on the repository's object: a file removed for good, by an administrator. */
async function remove(
  access: CollabAccess,
  repoId: number,
  oid: string,
  /** They know the default branch uses it; else 409 `lfs-in-use` when it does. */
  inUse: boolean,
): Promise<void> {
  await callRepo(
    access,
    repoId,
    "DELETE",
    "/lfs/files/" + oid + (inUse ? "?in_use=true" : ""),
  );
}

/** `GET /lfs/files/:oid` on the repository's object: how a file stands, for somebody who may write. */
async function stand(
  access: CollabAccess,
  repoId: number,
  oid: string,
): Promise<Lfs.Stand> {
  const response = await callRepo(access, repoId, "GET", "/lfs/files/" + oid);
  return await response.json<Lfs.Stand>();
}

export { batch, read, remove, stand, verify, write };
