// RepoService's upload stream (githost/githost#286): a file chosen on a repository's page goes up as
// its own request, before its commit, and is stored as a pack of its one blob as it arrives
// (blob-pack.ts). Its bytes go between the caller and the engine's put here, never through the
// Repo object, which reserves them, opens the receive and learns the blob's id (commits-stage.ts).
// The page's commit then names the file by that receive's id.
//
// Bounds: 3 subrequests, whatever the file's size: the object's stage, the engine's put, the
// object's stored. A refusal makes fewer. Its CPU is blob-pack's: two native SHA-1s and a CRC-32
// and an Adler-32 in JS over at most 25 MiB.
import {
  getAuthClaims,
  importIssuerKeys,
  type ServiceSub,
} from "@githost/lib/claims";
import type { TransformStream as Transform } from "@cloudflare/workers-types";
import { engineService } from "@githost/engine/client";
import { credentialHash } from "@githost/lib/claims-cache";
import { findLeaks, LEAK_TAIL, MAX_LEAKS } from "@githost/lib/leaked";
import { findOutside, LONGEST } from "@githost/lib/outside-tokens";
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import * as Parse from "../issues/issues-parse.ts";
import {
  actingOf,
  bearerOf,
  objectAccess,
} from "../releases/releases-service.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import { INDEX_BYTES, blobPack } from "./blob-pack.ts";
import { COMMITS_SERVICE_ROUTES } from "./commits-routes.ts";
import type * as CommitsStage from "./commits-stage.ts";
import type { Uploaded } from "./commits.ts";

/** RepoService's claim to its own object for an upload: S(repo, "uploads"). */
const PURPOSE = "uploads";

/** githost's own tokens in an upload, by holder and hash: never their text. */
interface Leaked {
  readonly account: number;
  readonly hash: string;
}

/** Another service's key in an upload, by type, hash and line: never its text. */
interface Outside {
  readonly type: string;
  readonly hash: string;
  readonly line: number;
}

/** What's kept of the bytes so far for the next piece's scan: a byte short of the longest match of either kind. */
const TAIL = Math.max(LEAK_TAIL, LONGEST - 1);

const latin1 = new TextDecoder("latin1");

/** The newlines in `bytes` before `end`. */
function newlines(bytes: Uint8Array, end: number): number {
  let n = 0;
  for (let i = 0; i < end; i++) if (bytes[i] === 0x0a) n += 1;
  return n;
}

/**
 * A pass-through that scans the bytes for githost's tokens as they go (secret scanning, as a commit's
 * own bytes are: repo/leaked.ts). Each piece is scanned with the last LEAK_TAIL bytes before it, so a
 * token split across two is found whole; at most MAX_LEAKS distinct.
 */
function scanned(): {
  stream: Transform<Uint8Array, Uint8Array>;
  found: () => Promise<{
    leaked: Leaked[];
    more: boolean;
    outside: Outside[];
    outsideMore: boolean;
  }>;
} {
  let tail = new Uint8Array(0);
  const tokens = new Map<string, number>();
  let more = false;
  // Other services' keys too (lib's outside-tokens.ts), each by its text until the end, and its line.
  const keys = new Map<string, { type: string; line: number }>();
  let outsideMore = false;
  /** The newlines before `tail`'s first byte. */
  let lines = 0;
  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, c) {
      const both = new Uint8Array(tail.length + chunk.length);
      both.set(tail);
      both.set(chunk, tail.length);
      const f = findLeaks(both, MAX_LEAKS);
      more ||= f.more;
      for (const l of f.leaks)
        if (tokens.size < MAX_LEAKS) tokens.set(l.token, l.accountId);
        else if (!tokens.has(l.token)) more = true;
      for (const k of findOutside(both)) {
        if (k.end <= tail.length) continue;
        const key = latin1.decode(both.subarray(k.start, k.end));
        if (keys.has(key)) continue;
        if (keys.size === MAX_LEAKS) outsideMore = true;
        else
          keys.set(key, {
            type: k.type,
            line: lines + 1 + newlines(both, k.start),
          });
      }
      const kept = Math.max(0, both.length - TAIL);
      lines += newlines(both, kept);
      tail = both.slice(kept);
      c.enqueue(chunk);
    },
  });
  const found = async () => ({
    leaked: await Promise.all(
      [...tokens].map(async ([token, account]) => ({
        account,
        hash: await credentialHash(token),
      })),
    ),
    more,
    outside: await Promise.all(
      [...keys].map(async ([key, { type, line }]) => ({
        type,
        hash: await credentialHash(key),
        line,
      })),
    ),
    outsideMore,
  });
  return { stream, found };
}

function invalid(message: string): never {
  throw new HttpError({ status: 422, type: "validation", message });
}

/** `/repos/:repoId/uploads` in repo's service scope. */
async function routeUploadsService(routing: Routing<Env>): Promise<Response> {
  const { env, request, url } = routing;
  const { route, params } = matchRoute(
    COMMITS_SERVICE_ROUTES,
    request.method,
    url.pathname,
  );
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(request, { keys, self: "repo" });
  requireAccepted(route, opened);
  const acting = actingOf(opened, bearerOf(request), PURPOSE);
  return await upload(
    env,
    request,
    url,
    acting,
    Parse.numberParam(params, "repoId"),
  );
}

/**
 * Stage at the object, stream the body through blobPack into the engine's put with its index after
 * it, then name the blob at the object. A body of another length than Content-Length is 400, and
 * its receive expires unnamed: nothing can commit it.
 */
async function upload(
  env: Env,
  request: Request,
  url: URL,
  acting: ServiceSub,
  repoId: number,
): Promise<Response> {
  const length = request.headers.get("Content-Length");
  if (length === null)
    throw new HttpError({
      status: 411,
      type: "length-required",
      message: "Content-Length is required",
    });
  const size = /^\d{1,9}$/.test(length) ? Number(length) : NaN;
  const branch =
    url.searchParams.get("branch") ?? invalid("branch is required");
  const body = request.body ?? new Response(new Uint8Array(0)).body!;
  const access: CollabAccess = await objectAccess(env, acting);
  const staged = await (
    await callRepo(access, repoId, "POST", "/commits/staged", { branch, size })
  ).json<CommitsStage.Staged>();

  const { stream, done } = blobPack(size);
  const scan = scanned();
  // The pack, then its index once blobPack has seen the last byte: the engine stores the index
  // beside the pack only when it names the pack's checksum.
  const withIndex = new TransformStream<Uint8Array, Uint8Array>({
    async flush(c) {
      c.enqueue((await done).index);
    },
  });
  const putting = engineService.putStream(
    { EngineService: env.EngineService },
    {
      ...staged.grant,
      key: staged.key,
      bytes: staged.bytes,
      index: INDEX_BYTES,
      indexAfter: true,
    },
    body.pipeThrough(scan.stream).pipeThrough(stream).pipeThrough(withIndex),
  );
  const [put, made] = await Promise.allSettled([putting, done]);
  if (made.status === "rejected")
    throw new HttpError({
      status: 400,
      type: "contract",
      message:
        "the body isn't the " + String(size) + " bytes Content-Length says",
    });
  if (put.status === "rejected") throw put.reason;
  const { oid } = made.value;
  // A token in it refuses it at the object, which ends the receive and tells each holder's account.
  // So does another service's key its writer took no bypass for.
  const { leaked, more, outside, outsideMore } = await scan.found();
  await callRepo(access, repoId, "POST", "/commits/staged/" + staged.id, {
    branch,
    blob: oid,
    ...(leaked.length === 0 ? {} : { leaked, more }),
    ...(outside.length === 0 && !outsideMore ? {} : { outside, outsideMore }),
  });
  const answer: Uploaded = { id: staged.id, blob: oid, size };
  return new Response(JSON.stringify(answer), {
    status: 201,
    headers: { "Content-Type": "application/json" },
  });
}

export type { Leaked };
export { routeUploadsService };
