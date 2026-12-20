// EngineEgress: the Container's only way out (apps/gateway/src/internal.ts, its engine door,
// copied). EngineDomain registers it for each start with the repository in its props, so the egress
// knows which repository it serves without trusting the Container. Each request makes at most
// three calls (routes.ts, EGRESS_METHODS) and carries at most PART bytes; the Container drives
// multipart loops. A multipart upload's start, completion and abort also tell the repository's
// EngineDomain, which owns the upload until it ends and aborts it past its deadline (uploads.ts).
//   GET    /internal/imports/<repo>/<id>                 an uploaded import (one get)
//   GET    /internal/packs/<key>                         the whole pack, streamed, or its `Range` (one get)
//   POST   /internal/packs/<key>                         a pack of at most PART bytes (one put)
//   DELETE /internal/packs/<key>                         a refused pack the engine stored, and its index (one delete)
//   POST   /internal/packs/<key>/uploads                 → {uploadId}
//   POST   /internal/packs/<key>/uploads/<id>/<n>        part n (1-based, at most PART) → {partNumber, etag, md5}
//   POST   /internal/packs/<key>/uploads/<id>/complete   [{partNumber, etag}] → 201
//   DELETE /internal/packs/<key>/uploads/<id>            abort
//   POST   /internal/flights/<repo>/<hash>/<n|failed|end>  a flight's part (at most PART), its
//                                                         failed marker, or its end (crates/engine
//                                                         flight.rs)
//   DELETE /internal/flights/<repo>/<hash>/<n|failed|end>  one, once its followers are done
//   …      /internal/flights/<repo>/<hash>/<n>/uploads…  a part past PART: the four multipart routes
//   POST   /internal/packs/<repo>/cover-<name>/<n>       a cover's part, built as a flight (at most PART)
//   …      /internal/packs/<repo>/cover-<name>/<n>/uploads…  a cover's part past PART, the same way
// Each body stored is followed by its SHA-256 (hashed-body.ts). One that arrived changed is never
// stored: it's answered 502 with what arrived in `x-githost-changed`, and the engine sends it again.
// What R2 made of it is checked too, by its ETag, against the MD5 taken here of what arrived: a whole
// object's ETag is its MD5. An upload's is made from its parts' MD5s, so a part's answer carries the
// MD5 taken of it, and the engine makes the ETag the completion must have from those
// (`x-githost-etag`). One that differs is deleted, a call more.
// A PUT is the body alone, unchecked: an engine from before this, until its Container is replaced.
//
// A pack's index uses the same routes at its own key, `<repo>/<id>.idx` (packstore.ts validIndexKey).
// Search index segments use the same five routes at /internal/search/<repo>/<name>.seg; the R2 key
// is the path after /internal/. CI keys too, at /internal/ci/<repo>/…, each opened by its own key
// grant (egress-auth.ts mintKeyGrants), which EngineDomain gives only for the keys a `log` grant
// names (logs.ts zipOf): a job's log (`logs/<job>`) is only read, and a run attempt's logs ZIP
// (`logs-zip/<run>/<attempt>`) only written, by a single put or a multipart upload (logzip.rs).
//
// Every request carries the egress token EngineDomain minted for the call it serves
// (egress-auth.ts): writes only under that call's repository, and its lasting objects (packs/,
// search/) only when the token says so (`p`: a push, a job, a merge); reads there or under a prefix
// the call holds a read grant for (`x-githost-grant`).

import type {
  R2Bucket,
  R2Object,
  R2ObjectBody,
  R2PutOptions,
  R2UploadedPart,
} from "@cloudflare/workers-types";
import {
  type EgressClaims,
  type EngineSecrets,
  isEgressToken,
  prefixOf,
  verifyEgressToken,
  verifyGrant,
  verifyKeyGrant,
} from "./egress-auth.ts";
import {
  PART,
  indexKey,
  packKey as storedPackKey,
  sliced,
  validIndexKey,
  validPackKey,
  validReachKey,
} from "./packstore.ts";
import { hashedBody, OLD_TAIL, TAIL } from "./hashed-body.ts";
import { readerMay } from "./reader-egress.ts";
import { startOwned } from "./uploads.ts";

/** Search segment keys, after `search/`: `<repo>/<name>.seg`. */
const validSegmentKey = (key: string): boolean =>
  /^[^/]+\/[A-Za-z0-9-]+\.seg$/.test(key);

/** An import's upload, as the Container reads it back: `tmp/imports/<repo>/<uuid>`. */
const importKey = (object: string): string => `tmp/imports/${object}`;
/** `<repo>/<uuid>`, as /internal/imports/<object> takes it. */
const validImportObject = (o: string): boolean =>
  /^[^/]+\/[0-9a-f-]{36}$/.test(o);

/**
 * A CI key's path after /internal/ci/: the repository, then a job's log (`logs/<job>`) or a run
 * attempt's logs ZIP (`logs-zip/<run>/<attempt>`), then a multipart upload's path, if any.
 */
const CI_PATH =
  /^\/internal\/ci\/([^/]+)\/(logs\/[1-9][0-9]{0,15}|logs-zip\/[1-9][0-9]{0,15}\/[1-9][0-9]{0,5})(\/uploads(?:\/([^/]+)(?:\/(\d+|complete))?)?)?$/;

/** An R2 object as a response, its body re-sliced. */
const objectResponse = (obj: R2ObjectBody): Response =>
  new Response(sliced(obj.body), {
    headers: {
      "content-length": String(obj.size),
      "content-type": "application/octet-stream",
    },
  });

/** `bytes=<first>-<last>`, the one form the Container sends; undefined: anything else. */
function rangeOf(
  header: string,
): { offset: number; length: number } | undefined {
  const m = /^bytes=(\d{1,15})-(\d{1,15})$/.exec(header);
  const [first, last] = [Number(m?.[1]), Number(m?.[2])];
  return m !== null && last >= first
    ? { offset: first, length: last - first + 1 }
    : undefined;
}

/** A 206 of what R2 answered for `range`: to its end, or the object's when that comes first. */
function partResponse(
  obj: R2ObjectBody,
  range: { offset: number; length: number },
): Response {
  const length = Math.min(range.length, obj.size - range.offset);
  return new Response(sliced(obj.body), {
    status: 206,
    headers: {
      "content-length": String(length),
      "content-range": `bytes ${String(range.offset)}-${String(range.offset + length - 1)}/${String(obj.size)}`,
      "content-type": "application/octet-stream",
    },
  });
}

const forbidden = (): Response => new Response("forbidden\n", { status: 403 });
const notFound = (): Response => new Response("not found\n", { status: 404 });
const json = (v: unknown, status = 200): Response =>
  Response.json(v, { status });

/**
 * What EngineDomain gives each Container start (EngineEgress's props): the repository it serves; or,
 * for a reader's (engine-reader.ts), `reader`: any repository's, reads only.
 */
export interface EgressProps {
  readonly repo?: string | undefined;
  readonly reader?: boolean | undefined;
}

/** The EngineDomain that owns a repository's multipart uploads (uploads.ts). */
export interface UploadOwner {
  /** Started: abort at `until` unless it ends first. */
  own(
    repo: string,
    key: string,
    uploadId: string,
    until: number,
  ): Promise<void>;
  /** Completed or aborted. */
  ended(repo: string, uploadId: string): Promise<void>;
}

/**
 * What the egress needs: the bucket, the secrets its tokens derive from, the start's repository,
 * and the uploads' owner.
 */
export interface EgressContext {
  packs: R2Bucket;
  uploads: UploadOwner;
  secrets: EngineSecrets;
  /** The repository this Container start serves (the entrypoint's props); undefined: any. */
  repo: string | undefined;
  /**
   * A reader's Container (engine-reader.ts): any repository's packs under the call's token, and
   * reads of them only: no write, no tmp, no upload, no import, search or CI object.
   */
  readOnly?: boolean | undefined;
  now: number;
}

/** One egress request: its token checked, then its few calls (routes.ts, EGRESS_METHODS). */
export async function egress(
  req: Request,
  c: EgressContext,
): Promise<Response> {
  const url = new URL(req.url);
  const token = req.headers.get("x-githost-egress");
  if (!isEgressToken(token)) return forbidden();
  const scope: EgressClaims | undefined = await verifyEgressToken(
    c.secrets,
    token,
    c.now,
  );
  if (
    scope === undefined ||
    (c.repo !== undefined && scope.w !== c.repo) ||
    !/^\/internal\/(packs|search|imports|ci|flights)\//.test(url.pathname)
  )
    return forbidden();
  if (c.readOnly === true && !readerMay(req.method, url.pathname))
    return forbidden();
  if (url.pathname.startsWith("/internal/ci/"))
    return ciEgress(req, url, scope, c);
  if (url.pathname.startsWith("/internal/flights/"))
    return flightEgress(req, url, scope, c);
  if (COVER_PART_PATH.test(url.pathname))
    return coverPartEgress(req, url, scope, c);
  /**
   * Writes only under the call's own repository's prefix, lasting ones only with `p`; reads there,
   * or under a granted prefix.
   */
  const allowed = async (
    key: string,
    access: "read" | "tmp" | "write",
  ): Promise<boolean> => {
    const p = prefixOf(key);
    if (p === undefined) return false;
    if (p === scope.w) return access !== "write" || scope.p;
    return (
      access === "read" &&
      (await verifyGrant(
        c.secrets,
        scope,
        p,
        req.headers.get("x-githost-grant") ?? "",
      ))
    );
  };
  const imp = /^\/internal\/imports\/(.+)$/.exec(url.pathname)?.[1];
  if (imp !== undefined && req.method === "GET") {
    if (!validImportObject(imp)) return notFound();
    if (!(await allowed(imp, "read"))) return forbidden();
    const obj = await c.packs.get(importKey(imp));
    if (obj === null) return notFound();
    return objectResponse(obj);
  }
  const m =
    /^\/internal\/(packs|search)\/([^/]+\/[^/]+)(?:\/uploads(?:\/([^/]+)(?:\/(\d+|complete))?)?)?$/.exec(
      url.pathname,
    );
  if (m === null) return notFound();
  const [, kind, key, uploadId, part] = m;
  if (key === undefined) return notFound();
  if (
    kind === "packs"
      ? !validPackKey(key) && !validIndexKey(key) && !validReachKey(key)
      : !validSegmentKey(key)
  )
    return notFound();
  const isUpload = url.pathname.includes("/uploads");
  const packKey =
    kind === "packs" ? storedPackKey : (k: string): string => `search/${k}`;
  const access =
    !isUpload && req.method === "GET"
      ? "read"
      : packKey(key).startsWith("tmp/")
        ? "tmp"
        : "write";
  if (!(await allowed(key, access))) return forbidden();
  return objectCall(req, c, scope, {
    key: packKey(key),
    upload: isUpload,
    uploadId,
    part,
    contentType: undefined,
  });
}

/** A part's multipart routes after its path: `/uploads`, `/uploads/<id>`, `…/<piece>`, `…/complete`. */
const UPLOADS = String.raw`(\/uploads(?:\/([^/]+)(?:\/(\d+|complete))?)?)?`;

/**
 * The last part's metadata, its pack's length and trailer, which the follower checks: on its put,
 * or on the start of its multipart upload, whose object keeps it. Undefined for any other part.
 */
function lastPart(req: Request): Record<string, string> | undefined {
  const total = req.headers.get("x-githost-flight-total");
  const trailer = req.headers.get("x-githost-flight-trailer");
  return total !== null &&
    /^\d{1,15}$/.test(total) &&
    trailer !== null &&
    /^[0-9a-f]{40}$/.test(trailer)
    ? { total, trailer }
    : undefined;
}

/**
 * A flight's part: `flights/<repo>/<hash>/<n>` (n < 40), `…/failed`, or `…/end` (the pack's
 * total and trailer, for a flight whose last part couldn't say them: built in memory). Put and
 * deleted, never read here (the Worker reads them from R2 itself), and only under the call's own
 * repository: a reader's token names the
 * repository it serves, a writer's its own. Not lasting (no `p` needed): nothing a repository lists,
 * and R2's lifecycle rule on `flights/` takes what's left. A part past PART (they grow with the
 * pack, flight.rs part_size) is a multipart upload of pieces, owned as any (uploads.ts): still one
 * object, which the follower reads with one get.
 */
const FLIGHT_PATH = new RegExp(
  String.raw`^\/internal\/flights\/([^/]+)\/([0-9a-f]{64})\/([0-9]|[1-3][0-9]|failed|end)` +
    UPLOADS +
    "$",
);

async function flightEgress(
  req: Request,
  url: URL,
  scope: EgressClaims,
  c: EgressContext,
): Promise<Response> {
  const m = FLIGHT_PATH.exec(url.pathname);
  if (m === null) return notFound();
  const [, repo, hash, name, uploads, uploadId, part] = m;
  if (repo === undefined || hash === undefined || name === undefined)
    return notFound();
  if (repo !== scope.w) return forbidden();
  const key = `flights/${repo}/${hash}/${name}`;
  if (uploads !== undefined)
    return name === "failed" || name === "end"
      ? notFound()
      : objectCall(req, c, scope, {
          key,
          upload: true,
          uploadId,
          part,
          contentType: undefined,
          customMetadata: lastPart(req),
        });
  if (req.method === "DELETE") {
    await c.packs.delete(key);
    return new Response(null, { status: 204 });
  }
  if (!stores(req)) return notFound();
  const customMetadata = lastPart(req);
  return putWhole(
    req,
    c.packs,
    key,
    customMetadata === undefined ? {} : { customMetadata },
  );
}

/**
 * A part of a cover built as a flight: `<repo>/cover-<name>/<n>` (n < 40), stored at
 * `packs/<repo>/cover-<name>/<n>`. Put only, under the call's own
 * repository and only by a lasting writer (`p`: the cover's job): RepoDomain lists the cover and
 * deletes its parts (POST /packs/delete-parts), never the engine. The last part says the pack's
 * length and trailer, as a flight's does, for the clones following it.
 */
const COVER_PART_PATH = new RegExp(
  String.raw`^\/internal\/packs\/([^/]+)\/(cover-[A-Za-z0-9-]{1,80})\/([0-9]|[1-3][0-9])` +
    UPLOADS +
    "$",
);

async function coverPartEgress(
  req: Request,
  url: URL,
  scope: EgressClaims,
  c: EgressContext,
): Promise<Response> {
  const m = COVER_PART_PATH.exec(url.pathname);
  const [, repo, name, n, uploads, uploadId, part] = m ?? [];
  if (repo === undefined || name === undefined || n === undefined)
    return notFound();
  if (repo !== scope.w || !scope.p) return forbidden();
  if (uploads !== undefined)
    return objectCall(req, c, scope, {
      key: storedPackKey(`${repo}/${name}/${n}`),
      upload: true,
      uploadId,
      part,
      contentType: undefined,
      customMetadata: lastPart(req),
    });
  if (!stores(req)) return notFound();
  const customMetadata = lastPart(req);
  return putWhole(
    req,
    c.packs,
    storedPackKey(`${repo}/${name}/${n}`),
    customMetadata === undefined ? {} : { customMetadata },
  );
}

/** A body to store: its stream, and what tells whether it, and what R2 made of it, is what was sent. */
interface Arriving {
  readonly stream: ReadableStream<Uint8Array>;
  /** Its MD5 as it arrived: the ETag R2 must give it as a whole object. Undefined for a PUT's. */
  readonly etag: Promise<string> | undefined;
  /** What arrived, when it isn't what was sent. */
  readonly changed: () => string | undefined;
}

/** The body `req` stores, of 1 to PART bytes: a POST's, with its SHA-256 after it, or a PUT's alone. */
function arriving(req: Request): Arriving | Response {
  const hashed = req.method === "POST";
  const after = !hashed
    ? 0
    : req.headers.get("x-githost-tail") === "sha256"
      ? TAIL
      : OLD_TAIL;
  const size = Number(req.headers.get("content-length")) - after;
  if (req.body === null || !(size > 0 && size <= PART))
    return new Response(
      `body of 1..${String(PART)} bytes with a length required\n`,
      { status: 411 },
    );
  if (!hashed)
    return { stream: req.body, etag: undefined, changed: () => undefined };
  const body = hashedBody(req.body, size, after);
  return {
    stream: body.stream,
    etag: body.md5,
    changed: () => {
      const c = body.changed();
      return c === undefined
        ? undefined
        : c.arrived === undefined
          ? c.message
          : `sha256 ${c.arrived}`;
    },
  };
}

/** What was sent isn't what arrived (or what R2 made of it), and isn't stored: send it again. */
const changedBody = (arrived: string): Response =>
  new Response("arrived changed, and not stored\n", {
    status: 502,
    headers: { "x-githost-changed": arrived },
  });

/** `store`, or the answer to a body that arrived changed. */
async function storing<T>(
  body: Arriving,
  store: (stream: ReadableStream<Uint8Array>) => Promise<T>,
): Promise<T | Response> {
  try {
    return await store(body.stream);
  } catch (e) {
    // R2's own error says only that the stream failed.
    const arrived = body.changed();
    if (arrived === undefined) throw e;
    return changedBody(arrived);
  }
}

/** The body of `req` stored whole at `key`: one put, and a delete if R2 holds something else. */
async function putWhole(
  req: Request,
  packs: R2Bucket,
  key: string,
  options: R2PutOptions,
): Promise<Response> {
  const body = arriving(req);
  if (body instanceof Response) return body;
  const stored = await storing(body, (s) => packs.put(key, s, options));
  if (stored instanceof Response) return stored;
  if (body.etag !== undefined && stored.etag !== (await body.etag)) {
    await packs.delete(key);
    return changedBody(`etag ${stored.etag}`);
  }
  return new Response(null, { status: 201 });
}

/** Whether `req` stores a body: hashed (POST), or alone (PUT). */
const stores = (req: Request): boolean =>
  req.method === "POST" || req.method === "PUT";

/** Where one request lands: its R2 key, and the multipart upload's id and part, if it's one's. */
interface ObjectAt {
  readonly key: string;
  /** Under `/uploads`: a multipart upload's start, part, completion or abort. */
  readonly upload: boolean;
  readonly uploadId: string | undefined;
  /** A part's number, or `complete`. */
  readonly part: string | undefined;
  /** The object's Content-Type in R2, set when it's written; undefined: none. */
  readonly contentType: string | undefined;
  /** The object's custom metadata, set when it's written (a flight's last part); undefined: none. */
  readonly customMetadata?: Record<string, string> | undefined;
}

/** R2's most pieces in one multipart upload: a piece's number is 1 to this. */
const PIECES_MAX = 10_000;

/** What a request does in R2, once its access is checked (routes.ts, EGRESS_METHODS, counts it). */
async function objectCall(
  req: Request,
  c: EgressContext,
  scope: EgressClaims,
  at: ObjectAt,
): Promise<Response> {
  const { key, upload: isUpload, uploadId, part } = at;
  const meta = {
    ...(at.contentType === undefined
      ? {}
      : { httpMetadata: { contentType: at.contentType } }),
    ...(at.customMetadata === undefined
      ? {}
      : { customMetadata: at.customMetadata }),
  };
  if (!isUpload && req.method === "GET") {
    const asked = req.headers.get("range");
    if (asked === null) {
      const obj = await c.packs.get(key);
      return obj === null ? notFound() : objectResponse(obj);
    }
    const range = rangeOf(asked);
    if (range === undefined)
      return new Response("bad range\n", { status: 416 });
    const obj = await c.packs.get(key, { range });
    return obj === null ? notFound() : partResponse(obj, range);
  }
  if (!isUpload && stores(req)) return putWhole(req, c.packs, key, meta);
  if (!isUpload && req.method === "DELETE") {
    const index = indexKey(key);
    await c.packs.delete(index === undefined ? key : [key, index]);
    return new Response(null, { status: 204 });
  }
  if (isUpload && uploadId === undefined && req.method === "POST") {
    // Owned until it ends, at most as long as the token that can finish it (aborted if it can't be).
    const up = await startOwned(
      () => c.packs.createMultipartUpload(key, meta),
      (uploadId) => c.uploads.own(scope.w, key, uploadId, scope.exp),
    );
    return json({ uploadId: up.uploadId }, 201);
  }
  if (uploadId !== undefined) {
    const up = c.packs.resumeMultipartUpload(key, uploadId);
    if (part !== undefined && part !== "complete" && stores(req)) {
      const piece = Number(part);
      if (!(piece >= 1 && piece <= PIECES_MAX)) return notFound();
      const body = arriving(req);
      if (body instanceof Response) return body;
      const p = await storing(body, (s) => up.uploadPart(piece, s));
      if (p instanceof Response) return p;
      return json({
        partNumber: p.partNumber,
        etag: p.etag,
        md5: await body.etag,
      });
    }
    if (part === "complete" && req.method === "POST") {
      const parts = await req.json<R2UploadedPart[]>();
      if (!Array.isArray(parts) || parts.length > PIECES_MAX)
        return new Response(`at most ${String(PIECES_MAX)} pieces\n`, {
          status: 400,
        });
      const etag = req.headers.get("x-githost-etag");
      let stored: R2Object;
      try {
        // Without the MD5s the parts were answered with.
        stored = await up.complete(
          parts.map(({ partNumber, etag }) => ({ partNumber, etag })),
        );
      } catch (e) {
        // A retried completion whose first try stored the object but lost its answer finds the
        // upload gone. The object at its key is that completion if it's made of the same parts, or
        // has the length an engine from before the hashes says (x-githost-length): a flight's or
        // cover's key names its content, so it can't be another.
        const said = Number(req.headers.get("x-githost-length") ?? "");
        const obj = etag !== null || said > 0 ? await c.packs.head(key) : null;
        if (
          obj === null ||
          (etag === null ? obj.size !== said : obj.etag !== etag)
        )
          throw e;
        stored = obj;
      }
      const whole = etag === null || stored.etag === etag;
      if (!whole) await c.packs.delete(key);
      await c.uploads.ended(scope.w, uploadId);
      if (!whole) return changedBody(`etag ${stored.etag}`);
      return new Response(null, { status: 201 });
    }
    if (part === undefined && req.method === "DELETE") {
      await up.abort();
      await c.uploads.ended(scope.w, uploadId);
      return new Response(null, { status: 204 });
    }
  }
  return notFound();
}

/**
 * /internal/ci/<repo>/…: a CI key, opened only by its own key grant (`x-githost-grant`), under the
 * call's own repository. A job's log is read (GET); a run attempt's logs ZIP is written (a put, or
 * a multipart upload's start, parts, completion or abort), and only by a call that writes (`p`).
 * Anything else, a read of the ZIP or a write of a log among it, is refused.
 */
async function ciEgress(
  req: Request,
  url: URL,
  scope: EgressClaims,
  c: EgressContext,
): Promise<Response> {
  const m = CI_PATH.exec(url.pathname);
  if (m === null) return notFound();
  const [, repo, rest, uploads, uploadId, part] = m;
  if (repo === undefined || rest === undefined) return notFound();
  const key = `ci/${repo}/${rest}`;
  if (
    repo !== scope.w ||
    !(await verifyKeyGrant(
      c.secrets,
      scope,
      key,
      req.headers.get("x-githost-grant") ?? "",
    ))
  )
    return forbidden();
  const isUpload = uploads !== undefined;
  const zip = rest.startsWith("logs-zip/");
  const allowed = zip
    ? scope.p && (isUpload ? req.method !== "GET" : stores(req))
    : !isUpload && req.method === "GET";
  if (!allowed) return forbidden();
  return objectCall(req, c, scope, {
    key,
    upload: isUpload,
    uploadId,
    part,
    contentType: zip ? "application/zip" : undefined,
  });
}
