// EngineDomain: one per repository storage key (getByName(repo)), which starts and fronts its Container. Every call
// carries a pack grant from repo, verified before anything else (grants.ts); then the Domain mints the Container's
// egress token for that call (egress-auth.ts), sizes and starts the Container (engine-size.ts), and forwards the call
// in the native engine's terms. Answers pass back as the engine gives them; engine-client.ts reads them into the
// contract's types. Where no Container runs (local development, tests), the native engine at ENGINE_URL stands in,
// sized the same way.
//
// Calls: 1, the Container (2 when the grant names packs to forget that this one
// hasn't been told of: the engine retires them first).

// Unasked calls: a job's start goes on after its answer, within what POST /jobs declares, and one message says
// that what's reachable changed. The timers that hold a restart or a stop end the Container, asking whether it's busy at
// most BUSY_WAITS_MS.length times.
import { failureLine } from "@githost/lib/failure-line";
import { alarmAt } from "@githost/lib/alarm-at";
import { DurableObject } from "cloudflare:workers";
import type { Container, Fetcher, R2Bucket } from "@cloudflare/workers-types";
import { isNamed, noteUnnamed } from "@githost/lib/object-name";
import { importIssuerKeys } from "@githost/lib/claims";
import type { IssuerKeys } from "@githost/lib/claims";
import { readPrivateRing } from "@githost/lib/claims-sign";
import { sayWhenLeft } from "@githost/lib/client-left";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { Schema } from "@githost/lib/migrate";
import type { EngineEnv } from "./cloudflare.ts";
import * as Uploads from "./uploads.ts";
import { VisitorLine } from "./visitor-line.ts";
import type { EgressProps } from "./egress.ts";
import {
  type EngineSecrets,
  engineInbound,
  containerKey,
  type ContainerKey,
  kidOf,
  secretsFrom,
  mintEgress,
  mintKeyGrants,
} from "./egress-auth.ts";
import { PARTS_MAX } from "./flight-bounds.ts";
import {
  MAX_FETCHED_PULLS,
  ENGINE_CUT_TYPE,
  JOB_LOST,
  jobDeadlineMs,
  REPORT_INLINE_MAX,
  reportKey,
  type StoredPackJobReport,
  LAST_CHOICE,
  MAX_ROOTS_DELTA,
  REACH_CHANGED,
  rootsDigest,
  SEARCH_MAX_SEGMENTS,
} from "./engine.ts";
import type {
  FetchedPull,
  CheckResult,
  NameCounts,
  ReachesResult,
  IndexResult,
  Job,
  JobAccepted,
  JobLook,
  MirrorResult,
  PackJobReport,
  ReachChanged,
  Readable,
  TokensRule,
  Purpose,
  ReceiveHead,
  CoverResult,
  MergeResult,
  RewriteResult,
  JobRoots,
  RootsRead,
  FreshCommit,
  Split,
  ScanResult,
  SearchSegment,
  UploadPackHead,
} from "./engine.ts";
import {
  BYTES,
  classFor,
  counting,
  countOf,
  type EngineClass,
  type EngineSize,
  engineClasses,
  grown,
  NEEDS_OBJECTS,
  OBJECTS,
  outgrown,
  Quiesce,
  restartAfter,
  untilRead,
  withLimit,
} from "./engine-size.ts";
import { commandList, nativeHead } from "./framing.ts";
import { rootsBody } from "./roots-body.ts";
import { BUSY_WAITS_MS, drained, restartAt, staleStop } from "./restart.ts";
import { Ingest } from "./ingest.ts";
import { ToldPacks } from "./told-packs.ts";
import {
  deadlineOf,
  jobFaultKey,
  jobKey,
  type JobRecord,
  LAUNCH_LOOK_MS,
  LAUNCH_MISSES,
  LAUNCH_MS,
  pollDelay,
} from "./job-poll.ts";
import {
  packKey,
  readWhole,
  sliced,
  validPackKey,
  validReachKey,
  validRootsKey,
} from "./packstore.ts";
import { type Verified, verifyGranted } from "./grants.ts";
import { zipOf } from "./logs.ts";
import * as AgentKeys from "./agent-keys.ts";
import { fetched } from "./engine-client.ts";
import * as GithubDoor from "./github-door.ts";
import {
  readyOrRefused,
  resumeContainer,
  StartOnce,
  type StartPlan,
} from "./container-start.ts";
import { HEALTH_WAITS_MS, POLLS_PER_TURN } from "./routes.ts";
import { meterRows } from "@githost/lib/row-meter";

/** Where the engine listens inside the container (Dockerfile: --listen 0.0.0.0:8080). */
const PORT = 8080;
/** How long a stop (engine-size.ts) waits for calls in flight before it cuts them off. */
const STOP_WAIT_MS = 60_000;
/**
 * How long the engine has to say what it's serving (busy). One that takes the ask and never answers would hold the
 * stop, and every later call behind it, for good.
 */
const BUSY_LIMIT_MS = 5_000;
/** Seconds a call a stop cut says to wait: the engine's next start. */
const ENGINE_RESTART_RETRY_S = 10;
/** The host the Container calls for R2 (its --gateway): EngineEgress. */
export const EGRESS_HOST = "gateway.internal";

/** The Container's idle time before it sleeps (ENGINE_IDLE_MS; default 2 minutes). */
function engineIdleMs(env: EngineEnv): number {
  const v = Number(env.ENGINE_IDLE_MS);
  return Number.isFinite(v) && v >= 10_000 ? v : 2 * 60_000;
}

/** The secrets the Container's credentials derive from: each SERVICE_KEYS entry, in ring order. */
export function engineSecrets(serviceKeys: string): EngineSecrets {
  return readPrivateRing("SERVICE_KEYS", serviceKeys).map(
    (e) => `${e.kid}:${e.d}`,
  );
}

/** ctx.exports' loopback entrypoint, read with a check. */
function isFetcher(v: unknown): v is Fetcher {
  return (
    (typeof v === "object" || typeof v === "function") &&
    v !== null &&
    typeof Reflect.get(v, "fetch") === "function"
  );
}

/** Most bytes a framed head may take (the contract's head JSON: a grant, its scope, the commands). */
const MAX_HEAD_BYTES = 16 << 20;

/** `parts` then `rest`, as one stream piped natively. */
function joined(
  parts: readonly Uint8Array[],
  rest: ReadableStream<Uint8Array> | null,
): ReadableStream<Uint8Array> {
  const { readable, writable } = new IdentityTransformStream();
  void (async () => {
    const w = writable.getWriter();
    for (const p of parts) await w.write(p);
    w.releaseLock();
    if (rest === null) await writable.close();
    else await rest.pipeTo(writable);
  })().catch(() => {
    // The reader sees the failure as its stream's error.
  });
  return readable;
}

/** A framed body's head (4-byte length, JSON) read, and the rest of the body left unread. */
export async function readFramed(
  body: ReadableStream<Uint8Array>,
): Promise<{ head: unknown; rest: ReadableStream<Uint8Array> }> {
  const reader = body.getReader({ mode: "byob" });
  const len = await reader.readAtLeast(4, new Uint8Array(4));
  if (len.value === undefined || len.value.byteLength < 4)
    throw new HttpError({ status: 400, message: "No framed head" });
  const n = new DataView(len.value.buffer).getUint32(0);
  if (n > MAX_HEAD_BYTES)
    throw new HttpError({
      status: 413,
      message: "The framed head is too large",
    });
  const got = await reader.readAtLeast(n, new Uint8Array(n));
  if (got.value === undefined || got.value.byteLength < n)
    throw new HttpError({
      status: 400,
      message: "The framed head is cut short",
    });
  reader.releaseLock();
  let head: unknown;
  try {
    head = JSON.parse(new TextDecoder().decode(got.value));
  } catch {
    throw new HttpError({ status: 400, message: "The framed head isn't JSON" });
  }
  return { head, rest: body };
}

/** The most a follow's ask (`{hash, from}`) may be. */
const FOLLOW_ASK_BYTES = 1024;

/**
 * A small JSON body read off what's left of a framed request. readFramed read the head through
 * the same stream, so it can't be a Response's body again (workerd refuses a disturbed stream).
 */
async function smallJson(
  rest: ReadableStream<Uint8Array>,
  most: number,
): Promise<unknown> {
  const reader = rest.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > most) {
      await reader.cancel();
      throw new HttpError({ status: 413, message: "The ask is too large" });
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(n);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  try {
    const v: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return v;
  } catch {
    throw new HttpError({ status: 400, message: "The ask isn't JSON" });
  }
}

/** repo's pack_jobs ids: a UUID, or anything as plain. */
const JOB_ID = /^[A-Za-z0-9-]{1,64}$/;

const strings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === "string");
const OID = /^[0-9a-f]{40}$/;
/**
 * A code call's `lazy` (CodeRequest): granted packs the Container fills only if the read names an
 * object the others lack (code.rs view_for). It narrows what a cold engine fills, never what the
 * grant reaches, so it rides beside the signed scope; a key the grant doesn't list is the caller's
 * bug, refused.
 */
function lazyOf(body: unknown, keys: readonly string[]): readonly string[] {
  const lazy: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "lazy")
      : undefined;
  if (!strings(lazy) || !lazy.every((k) => keys.includes(k)))
    throw new HttpError({
      status: 400,
      type: "lazy",
      message: "A code call's lazy packs are some of its grant's keys",
    });
  return lazy;
}

/** What `body` says the repository holds (Sizing), as the headers a call to the engine is sized by (send). */
function sizesOf(body: unknown): [string, number][] {
  return (
    [
      [OBJECTS, "objects"],
      [BYTES, "bytes"],
    ] as const
  ).flatMap(([name, f]): [string, number][] => {
    const n: unknown = Reflect.get(Object(body), f);
    return count(n) ? [[name, n]] : [];
  });
}

/** A code search segment's R2 key (search.rs key_name), and an index build's prefix for its new one. */
const SEGMENT_KEY = /^search\/[^/]+\/[A-Za-z0-9-]+\.seg$/;
const SEGMENT_PREFIX = /^search\/[^/]+\/[A-Za-z0-9-]+$/;
const count = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
/** What a fetch of pull requests is asked for (engine.ts FetchedPull). */
const isFetchedPulls = (v: unknown): v is FetchedPull[] =>
  Array.isArray(v) &&
  v.length <= MAX_FETCHED_PULLS &&
  v.every((p: unknown) => {
    if (typeof p !== "object" || p === null) return false;
    const of = (name: string): unknown => Reflect.get(p, name);
    const isOid = (id: unknown): boolean =>
      typeof id === "string" && OID.test(id);
    return (
      count(of("number")) &&
      isOid(of("head")) &&
      isOid(of("base")) &&
      (of("merged") === undefined || isOid(of("merged")))
    );
  });
/** A manifest's segment of `repo`'s index. */
const isSegment = (x: unknown, repo: string): x is SearchSegment => {
  if (typeof x !== "object" || x === null) return false;
  const key: unknown = Reflect.get(x, "key");
  return (
    typeof key === "string" &&
    SEGMENT_KEY.test(key) &&
    key.startsWith(`search/${repo}/`) &&
    count(Reflect.get(x, "docs")) &&
    count(Reflect.get(x, "bytes"))
  );
};

/**
 * What a read by id is checked against (Readable, less its ids), of `repo`, whose listed packs are `live`; or what's
 * wrong with it.
 */
function readableOf(
  given: unknown,
  repo: string,
  live: ReadonlySet<string>,
): Omit<Readable, "ids"> | string {
  if (typeof given !== "object" || given === null)
    return "readable is an object";
  const reach: unknown = Reflect.get(given, "reach");
  const fresh: unknown = Reflect.get(given, "fresh");
  const sha256: unknown = Reflect.get(given, "reachSha256");
  if (
    reach !== null &&
    (typeof reach !== "string" ||
      !validReachKey(reach) ||
      !reach.startsWith(`${repo}/`))
  )
    return "reach isn't a set of this repository";
  if (!strings(fresh) || !fresh.every((k) => live.has(k)))
    return "fresh packs are live packs";
  // A set is read only with its hash, so one goes with the other.
  if (reach === null)
    return sha256 === undefined
      ? { reach, fresh }
      : "readable names no set, and gives a reachSha256";
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256))
    return "reachSha256 is its set's SHA-256 in hex";
  return { reach, reachSha256: sha256, fresh };
}

/**
 * The job, checked against the grant: a repack merges only live packs (its scope's keys); a
 * rewrite copies one of them; each writes a new key under the repository's prefix.
 */
function jobOf(raw: unknown, v: Verified): Job {
  const bad = (message: string): never => {
    throw new HttpError({ status: 400, message });
  };
  if (typeof raw !== "object" || raw === null) return bad("No job");
  const get = (k: string): unknown => Reflect.get(raw, k);
  const kind = get("kind");
  const live = new Set(v.scope.keys);
  const newKey = (field = "key"): string => {
    const key = get(field);
    if (
      typeof key !== "string" ||
      !validPackKey(key) ||
      !key.startsWith(`${v.claim.repo}/`) ||
      live.has(key)
    )
      return bad(`The job's ${field} isn't a new pack of this repository`);
    return key;
  };
  const rootsKey = (): string => {
    const key = get("rootsKey");
    return typeof key === "string" &&
      validRootsKey(key) &&
      key.startsWith(`${v.claim.repo}/`)
      ? key
      : bad("rootsKey isn't a job's roots in this repository");
  };
  // A scan's, rewrite's or check's roots (engine.ts JobRoots): the object and the change from it.
  const jobRoots = (): JobRoots => {
    const r = get("roots");
    if (typeof r !== "object" || r === null)
      return bad("A job's roots are an object");
    const key: unknown = Reflect.get(r, "key");
    const count: unknown = Reflect.get(r, "count");
    const d: unknown = Reflect.get(r, "delta");
    if (
      typeof key !== "string" ||
      !validRootsKey(key) ||
      !key.startsWith(`${v.claim.repo}/`)
    )
      return bad("A job's roots key isn't a job's roots in this repository");
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
      return bad("A job's roots carry their count");
    if (d === undefined) return { key, count };
    const ids = (x: unknown): x is string[] =>
      Array.isArray(x) && x.every((o) => typeof o === "string" && OID.test(o));
    if (typeof d !== "object" || d === null)
      return bad("A job's delta is an object");
    const base: unknown = Reflect.get(d, "base");
    const visible: unknown = Reflect.get(d, "visible");
    const kept: unknown = Reflect.get(d, "kept");
    const removed: unknown = Reflect.get(d, "removed");
    if (
      typeof base !== "number" ||
      !Number.isSafeInteger(base) ||
      base < 0 ||
      !ids(visible) ||
      !ids(kept) ||
      !ids(removed)
    )
      return bad("A job's delta is a count and three lists of object ids");
    if (visible.length + kept.length + removed.length > MAX_ROOTS_DELTA)
      return bad(
        `A job's delta carries at most ${String(MAX_ROOTS_DELTA)} ids`,
      );
    return { key, count, delta: { base, visible, kept, removed } };
  };
  // A reclaim job's split (engine.ts Split): a count of roots, and hidden packs among the live.
  const split = (): Split => {
    const visible = get("visible");
    const hidden = get("hidden");
    if (
      typeof visible !== "number" ||
      !Number.isSafeInteger(visible) ||
      visible < 0
    )
      return bad("A job's visible roots are a count");
    if (!strings(hidden) || !hidden.every((k) => live.has(k)))
      return bad("A job's hidden packs are live packs");
    return { visible, hidden };
  };
  switch (kind) {
    case "repack": {
      const merge = get("merge");
      if (
        !strings(merge) ||
        merge.length === 0 ||
        !merge.every((k) => live.has(k))
      )
        // One pack is enough: a pack overlapping older ones is merged alone (repo's repackPlan).
        return bad("A repack merges live packs");
      const given = get("readable");
      if (given === undefined) return { kind, merge, key: newKey() };
      const readable = readableOf(given, v.claim.repo, live);
      if (typeof readable === "string") return bad(`A repack's ${readable}`);
      return {
        kind,
        merge,
        key: newKey(),
        readable,
      };
    }
    case "scan": {
      const reach = get("reach");
      if (
        typeof reach !== "string" ||
        !validReachKey(reach) ||
        !reach.startsWith(`${v.claim.repo}/`)
      )
        return bad("A scan's reach is a set of this repository");
      return { kind, roots: jobRoots(), ...split(), reach };
    }
    case "check":
      return { kind, roots: jobRoots(), ...split() };
    case "reaches": {
      const commit = get("commit");
      const files = get("files");
      if (typeof commit !== "string" || !OID.test(commit))
        return bad("The job's commit isn't an object id");
      if (typeof files !== "boolean")
        return bad("The job doesn't say whether to look for copies of files");
      return { kind, rootsKey: rootsKey(), commit, files };
    }
    case "cover": {
      const key = newKey();
      const isCover = (k: string): boolean =>
        k.startsWith(`${v.claim.repo}/cover-`) && validPackKey(k);
      if (!isCover(key)) return bad("A cover's key is named cover-");
      const index = get("index");
      const beyond = get("beyond");
      if (index !== undefined && index !== true)
        return bad("A cover's index is true or absent");
      const flight = get("flight");
      if (flight !== undefined) {
        const prefix: unknown =
          typeof flight === "object" && flight !== null
            ? Reflect.get(flight, "prefix")
            : undefined;
        const size: unknown =
          typeof flight === "object" && flight !== null
            ? Reflect.get(flight, "size")
            : undefined;
        if (index !== undefined || beyond !== undefined)
          return bad("Only a whole cover is built as a flight");
        if (
          typeof prefix !== "string" ||
          !coverPrefix(prefix, v.claim.repo) ||
          typeof size !== "number" ||
          !Number.isSafeInteger(size) ||
          size < 1
        )
          // A part's size has no most (flight.rs part_size, cover-ops.ts coverPartSize): one past
          // PART goes up as a multipart object (flight-bounds.ts PIECE_BYTES). Capped at PART here,
          // every cover past 16 × 64 MiB was refused before it started (r112, 2026-12-17).
          return bad(
            "A cover's flight is {prefix: <repo>/cover-<name>, size: a positive whole number}",
          );
        const sources = sourcesOf(
          typeof flight === "object" && flight !== null
            ? Reflect.get(flight, "sources")
            : undefined,
          v.claim.repo,
          v.scope.keys,
        );
        if (typeof sources === "string") return bad(sources);
        return {
          kind,
          rootsKey: rootsKey(),
          key,
          flight: {
            prefix,
            size,
            ...(sources === undefined ? {} : { sources }),
          },
        };
      }
      if (beyond === undefined)
        return { kind, rootsKey: rootsKey(), key, ...(index ? { index } : {}) };
      if (index !== undefined) return bad("A base is built beyond nothing");
      const base: unknown =
        typeof beyond === "object" && beyond !== null
          ? Reflect.get(beyond, "key")
          : undefined;
      const tip: unknown =
        typeof beyond === "object" && beyond !== null
          ? Reflect.get(beyond, "tip")
          : undefined;
      if (typeof base !== "string" || !isCover(base) || base === key)
        return bad(
          "A rest is built beyond another of this repository's covers",
        );
      if (typeof tip !== "string" || !OID.test(tip))
        return bad("A rest's base tip isn't an object id");
      return { kind, rootsKey: rootsKey(), key, beyond: { key: base, tip } };
    }
    case "rewrite": {
      const pack = get("pack");
      if (typeof pack !== "string" || !live.has(pack))
        return bad("A rewrite copies a live pack");
      const key = newKey();
      const extra = newKey("extra");
      if (extra === key) return bad("A rewrite's extra key isn't its key");
      const kept = newKey("kept");
      if (kept === key || kept === extra)
        return bad("A rewrite's kept key is a third of its own");
      const extraKept = newKey("extraKept");
      if (extraKept === key || extraKept === extra || extraKept === kept)
        return bad("A rewrite's extraKept key is a fourth of its own");
      return {
        kind,
        pack,
        roots: jobRoots(),
        key,
        extra,
        kept,
        extraKept,
        ...split(),
      };
    }
    case "index": {
      const target = get("target");
      const base = get("base");
      const prefix = get("prefix");
      const segments = get("segments");
      if (typeof target !== "string" || !OID.test(target))
        return bad("An index builds a commit");
      if (base !== null && (typeof base !== "string" || !OID.test(base)))
        return bad("An index's base is a commit, or null");
      if (
        typeof prefix !== "string" ||
        !SEGMENT_PREFIX.test(prefix) ||
        !prefix.startsWith(`search/${v.claim.repo}/`)
      )
        return bad("An index's prefix is under search/<repo>/");
      if (
        !Array.isArray(segments) ||
        segments.length > 2 * SEARCH_MAX_SEGMENTS ||
        !segments.every((x: unknown) => isSegment(x, v.claim.repo))
      )
        return bad("An index's segments are this repository's");
      return { kind, target, base, segments, prefix };
    }
    case "mirror": {
      const repoId = get("repoId");
      const privateRemote = get("privateRemote");
      const isPrivate = privateRemote !== undefined;
      if (isPrivate && get("remote") !== undefined)
        return bad("A mirror has one remote, public or private");
      const remote = isPrivate ? privateRemote : get("remote");
      const refs = get("refs");
      const key = get("key");
      if (
        typeof repoId !== "number" ||
        !Number.isSafeInteger(repoId) ||
        repoId <= 0
      )
        return bad("A mirror names its repository by id");
      const host: unknown = isObject(remote)
        ? Reflect.get(remote, "host")
        : undefined;
      const path: unknown = isObject(remote)
        ? Reflect.get(remote, "path")
        : undefined;
      if (
        typeof host !== "string" ||
        !MIRROR_HOST.test(host) ||
        typeof path !== "string" ||
        !MIRROR_PATH.test(path)
      )
        return bad("A mirror's remote is a host and an owner/name");
      if (
        !Array.isArray(refs) ||
        refs.length === 0 ||
        refs.length > MAX_MIRROR_REFS ||
        !refs.every(
          (r: unknown) =>
            Array.isArray(r) &&
            r.length === 2 &&
            typeof r[0] === "string" &&
            MIRROR_REF.test(r[0]) &&
            typeof r[1] === "string" &&
            OID.test(r[1]),
        )
      )
        return bad(
          `A mirror pushes 1 to ${String(MAX_MIRROR_REFS)} branches and tags, each by id`,
        );
      const held = AgentKeys.listedKeys([key]);
      const one = held[0];
      if (
        one === undefined ||
        !one.hosts.map((h) => h.toLowerCase()).includes(host.toLowerCase())
      )
        return bad(
          "A mirror's key is a saved key that goes to its remote's host",
        );
      return {
        kind,
        repoId,
        ...(isPrivate
          ? { privateRemote: { host: host.toLowerCase(), path } }
          : { remote: { host: host.toLowerCase(), path } }),
        refs: refs as [string, string][],
        key: { ...one, shape: { ...one.shape }, hosts: [...one.hosts] },
      };
    }
    case "fetch": {
      const repoId = get("repoId");
      const repository = get("repository");
      const [maxBytes, seconds, coming] = ["maxBytes", "seconds", "coming"].map(
        get,
      );
      if (
        typeof repoId !== "number" ||
        !Number.isSafeInteger(repoId) ||
        repoId <= 0
      )
        return bad("A fetch names its repository by id");
      if (
        typeof repository !== "string" ||
        !GithubDoor.REPOSITORY.test(repository)
      )
        return bad("A fetch names an owner/name on github.com");
      if (!count(maxBytes) || !count(seconds) || !count(coming))
        return bad("A fetch's limits are whole numbers");
      const tokens = tokensRuleOf(get("tokens"));
      if (tokens === undefined) return bad("A fetch carries a tokens rule");
      const pulls = get("pulls");
      if (pulls !== undefined && !isFetchedPulls(pulls))
        return bad("A fetch's pull requests are numbers and commits");
      return {
        kind,
        repoId,
        repository,
        key: newKey(),
        maxBytes,
        seconds,
        coming,
        tokens: { allow: tokens.allow, report: tokens.report },
        ...(pulls === undefined ? {} : { pulls }),
      };
    }
    default:
      return bad(
        "kind must be repack, scan, rewrite, index, check, mirror or fetch",
      );
  }
}

/** A mirror's remote host and owner/name, and the refs it mirrors (the default branch and tags). */
const MIRROR_HOST =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;
// Each part a name, never "." or ".." (which would climb out of the owner).
const MIRROR_PATH =
  /^(?!\.{1,2}\/)[A-Za-z0-9_.-]{1,100}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;
const MIRROR_REF = /^refs\/(heads|tags)\/[^\0\s~^:?*[\\]{1,200}$/;
/** The refs one mirror push carries: a branch and its release tags. */
const MAX_MIRROR_REFS = 1000;

const isObject = (v: unknown): v is object =>
  typeof v === "object" && v !== null;

/** A job's roots object, and for a scan, rewrite or check its count and delta (JobRoots). */
type RootsFrom = Pick<JobRoots, "key"> & Partial<JobRoots>;

/**
 * The engine's JSON body for a reclaim job: `body`'s fields and `roots`, the object ids stored at
 * `roots.key` with its delta applied and its count checked (roots-body.ts), streamed from R2 into
 * the body a line at a time. A check that fails cuts the body short, and the engine then says only
 * that its JSON ended early, at once or when the job is polled: `fault` is told why it was cut.
 */
async function withRoots(
  packs: R2Bucket,
  body: Record<string, unknown>,
  roots: RootsFrom,
  fault: (e: Error) => void,
): Promise<ReadableStream<Uint8Array>> {
  const stored = await packs.get(packKey(roots.key));
  if (stored === null)
    throw new Error(`The job's roots aren't stored (${roots.key})`);
  const reader = rootsBody(
    stored.body,
    body,
    roots.key,
    roots.delta,
    roots.count,
  ).getReader();
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      try {
        const r = await reader.read();
        if (r.done) c.close();
        else c.enqueue(r.value);
      } catch (e) {
        const why = e instanceof Error ? e : new Error(String(e));
        fault(why);
        c.error(why);
      }
    },
    cancel(why) {
      return reader.cancel(why);
    },
  });
}

/** A job's split as the engine's body reads it (reclaim.rs Split). */
function splitBody(job: Split): Record<string, unknown> {
  return { visible: job.visible, hidden: job.hidden };
}

/** The engine's answer as the report's: its JSON, which repo reads by kind (engine.ts). */
function jobResult(kind: Job["kind"], value: unknown): PackJobReport["result"] {
  // The engine's own JSON for each job (main.rs repack, reclaim.rs scan, rewrite and check, reaches.rs), as typed.
  switch (kind) {
    case "repack":
      return { ok: true, kind, value: value as MergeResult };
    case "scan":
      return { ok: true, kind, value: value as ScanResult };
    case "rewrite":
      return { ok: true, kind, value: value as RewriteResult };
    case "index":
      return { ok: true, kind, value: value as IndexResult };
    case "check": {
      const checked = checkResult(value);
      return checked === undefined
        ? { ok: false, error: "the engine's check answer isn't one" }
        : { ok: true, kind, value: checked };
    }
    case "reaches":
      return { ok: true, kind, value: value as ReachesResult };
    case "cover": {
      const covered = coverResult(value);
      return covered === undefined
        ? { ok: false, error: "the engine's cover answer isn't one" }
        : { ok: true, kind, value: covered };
    }
    case "mirror":
      return { ok: true, kind, value: value as MirrorResult };
    case "fetch":
      try {
        return { ok: true, kind, value: fetched(value) };
      } catch {
        return { ok: false, error: "the engine's fetch answer isn't one" };
      }
  }
}

/** A cover's answer as the engine gives it (cover.rs), or undefined. */
function coverResult(value: unknown): CoverResult | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const key: unknown = Reflect.get(value, "key");
  const objects: unknown = Reflect.get(value, "objects");
  const bytes: unknown = Reflect.get(value, "bytes");
  if (typeof key !== "string" || !count(objects) || !count(bytes))
    return undefined;
  const reheaded = Reflect.get(value, "reheaded") === true;
  // Its timings ride along when they're counts (the repository logs them); else they're left out.
  const msRaw: unknown = Reflect.get(value, "ms");
  const t = (k: string): unknown =>
    typeof msRaw === "object" && msRaw !== null
      ? Reflect.get(msRaw, k)
      : undefined;
  const fill = t("fill");
  const wait = t("wait");
  const build = t("build");
  const ms =
    count(fill) && count(wait) && count(build)
      ? { ms: { fill, wait, build } }
      : {};
  const parted: unknown = Reflect.get(value, "parted");
  const rh = reheaded ? { reheaded: true as const } : {};
  if (parted === undefined) return { key, objects, bytes, ...ms, ...rh };
  const prefix: unknown =
    typeof parted === "object" && parted !== null
      ? Reflect.get(parted, "prefix")
      : undefined;
  const parts: unknown =
    typeof parted === "object" && parted !== null
      ? Reflect.get(parted, "parts")
      : undefined;
  const total: unknown =
    typeof parted === "object" && parted !== null
      ? Reflect.get(parted, "total")
      : undefined;
  return typeof prefix === "string" &&
    prefix === key &&
    count(parts) &&
    parts > 0 &&
    count(total) &&
    total === bytes
    ? {
        key,
        objects,
        bytes,
        parted: { prefix, parts, total },
        ...ms,
        ...rh,
      }
    : undefined;
}

/** A cover's parts' prefix: `<repo>/cover-<name>`, the name URL- and path-safe (cover.rs). */
function coverPrefix(prefix: string, repo: string): boolean {
  return /^cover-[A-Za-z0-9-]{1,80}$/.test(
    prefix.startsWith(`${repo}/`) ? prefix.slice(repo.length + 1) : "",
  );
}

/**
 * A re-headed cover's sources (cover.rs `reheaded`): absent, or each a pack of `repo` the grant
 * lends (`granted`), named once, with its length. → them, or why not.
 */
function sourcesOf(
  raw: unknown,
  repo: string,
  granted: readonly string[],
): { key: string; bytes: number }[] | undefined | string {
  if (raw === undefined) return undefined;
  const why = "A cover's sources are the grant's packs, each {key, bytes} once";
  if (!Array.isArray(raw) || raw.length === 0) return why;
  const lent = new Set(granted);
  const seen = new Set<string>();
  const out: { key: string; bytes: number }[] = [];
  for (const s of raw) {
    const key: unknown =
      typeof s === "object" && s !== null ? Reflect.get(s, "key") : undefined;
    const bytes: unknown =
      typeof s === "object" && s !== null ? Reflect.get(s, "bytes") : undefined;
    if (
      typeof key !== "string" ||
      !key.startsWith(`${repo}/`) ||
      !lent.has(key) ||
      seen.has(key) ||
      typeof bytes !== "number" ||
      !Number.isSafeInteger(bytes) ||
      bytes < 32
    )
      return why;
    seen.add(key);
    out.push({ key, bytes });
  }
  return out;
}

/** A check's answer as the engine gives it (reclaim.rs walk_missing), or undefined. */
function checkResult(value: unknown): CheckResult | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const get = (k: string): unknown => Reflect.get(value, k);
  const objects = get("objects");
  const roots = get("roots");
  const total = get("missing_total");
  const complete = get("complete");
  const missing = named(get("missing"));
  const apartTotal = get("set_apart_total");
  const apart = named(get("set_apart"));
  const counted = nameCounts(get("names"));
  if (counted === undefined) return undefined;
  if (
    typeof objects !== "number" ||
    typeof roots !== "number" ||
    typeof total !== "number" ||
    typeof complete !== "boolean" ||
    typeof apartTotal !== "number" ||
    missing === undefined ||
    apart === undefined
  )
    return undefined;
  return {
    objects,
    roots,
    missing_total: total,
    complete,
    missing,
    set_apart_total: apartTotal,
    set_apart: apart,
    names: counted,
  };
}

/** A check's counts of entries by the rule their names break, or undefined. */
function nameCounts(value: unknown): NameCounts | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const get = (k: string): unknown => Reflect.get(value, k);
  const n = (k: string): number | undefined => {
    const v = get(k);
    return typeof v === "number" && Number.isSafeInteger(v) && v >= 0
      ? v
      : undefined;
  };
  const [dotGit, linked, long, other] = [
    n("dot_git"),
    n("linked_gitmodules"),
    n("too_long"),
    n("other"),
  ];
  if (
    dotGit === undefined ||
    linked === undefined ||
    long === undefined ||
    other === undefined
  )
    return undefined;
  return {
    dot_git: dotGit,
    linked_gitmodules: linked,
    too_long: long,
    other,
  };
}

/** A check's list of named objects ({id, root, is_root}), or undefined when it isn't one. */
function named(listed: unknown): CheckResult["missing"] | undefined {
  if (!Array.isArray(listed)) return undefined;
  const out: CheckResult["missing"] = [];
  for (const m of listed as unknown[]) {
    if (typeof m !== "object" || m === null) return undefined;
    const id: unknown = Reflect.get(m, "id");
    const root: unknown = Reflect.get(m, "root");
    const isRoot: unknown = Reflect.get(m, "is_root");
    if (
      typeof id !== "string" ||
      typeof root !== "string" ||
      typeof isRoot !== "boolean"
    )
      return undefined;
    out.push({ id, root, is_root: isRoot });
  }
  return out;
}

function errorOf(value: unknown, status: number): string {
  const e: unknown =
    typeof value === "object" && value !== null
      ? Reflect.get(value, "error")
      : undefined;
  return typeof e === "string" ? e : `the engine answered ${String(status)}`;
}

/** A route's purposes: what a grant must be for to make the call. */
const PURPOSES: Readonly<Record<string, readonly Purpose[]>> = {
  "receive-pack": ["push"],
  "upload-pack": ["fetch"],
  tail: ["fetch"],
  // A flight's follow: under the clone's fetch grant, or its `follow` grant, which outlives it.
  follow: ["fetch", "follow"],
  code: ["code", "fetch", "push", "job"],
  import: ["push"],
  adopt: ["push"],
  jobs: ["job"],
  search: ["code"],
  "logs-zip": ["log"],
};

const isListOfText = (x: unknown): boolean =>
  Array.isArray(x) && x.every((s) => typeof s === "string");

/** An adopt's `fresh` (FreshCommit), whose text the engine puts in a commit. */
const isFreshCommit = (x: unknown): x is FreshCommit =>
  isObject(x) &&
  typeof Reflect.get(x, "name") === "string" &&
  typeof Reflect.get(x, "email") === "string" &&
  Number.isSafeInteger(Reflect.get(x, "time")) &&
  typeof Reflect.get(x, "message") === "string" &&
  (Reflect.get(x, "without") === undefined ||
    isListOfText(Reflect.get(x, "without")));

/** Whether `x` is a list of object ids. */
const isOids = (x: unknown): x is string[] =>
  Array.isArray(x) &&
  x.every((o) => typeof o === "string" && /^[0-9a-f]{40}$/.test(o));

/** Most wants, and most haves, one tail names: a clone's refs, and a cover's heads. */
const MAX_TAIL_OIDS = 100_000;

export class EngineDomain extends DurableObject<EngineEnv> {
  private readonly starts = new StartOnce();
  private readonly told = new ToldPacks();
  /** Requests in flight, and a stop waiting for them (engine-size.ts). */
  private readonly quiesce = new Quiesce();
  private readonly visitors = new VisitorLine();
  private stopping: Promise<void> | null = null;
  /**
   * The stop in progress, when one waits for calls in flight: `drain`, whether to wait first for
   * the engine's own count of requests (restart.ts `drained`), which a stop that has already waited
   * STOP_WAIT_MS doesn't.
   */
  private go: ((drain: boolean) => void) | null = null;
  /** A restart held for the jobs running (restart): its deadline's timer, and why it's wanted. */
  private restartHeld: {
    readonly timer: ReturnType<typeof setTimeout>;
    readonly why: string;
  } | null = null;
  /**
   * When this instance found the running Container on an engine image a deploy has since replaced
   * (restart.ts staleStop); undefined while it runs the current one.
   */
  private staleSince: number | undefined;
  /** When this object last called its engine: a start's line says how long before. */
  private lastCall: number | undefined;
  /** Push bytes since the Container started: memory while a body streams, storage only at a call's start (ingest.ts). */
  private readonly ingested = new Ingest({
    get: () => this.ctx.storage.kv.get<number>("ingested"),
    put: (total) => this.ctx.storage.kv.put("ingested", total),
  });

  /** The uploads table (uploads.ts), checked once per wake; made by the first upload. */
  private readonly uploads: Schema;
  /** The repository whose grants this object has served, for a start without a name. */
  private served: string | undefined;

  constructor(ctx: EngineDomain["ctx"], env: EngineEnv) {
    super(ctx, env);
    noteUnnamed("Engine", ctx.id);
    this.uploads = new Schema(ctx.storage, Uploads.migrations);
    const c = this.container();
    if (c?.running === true)
      void ctx.blockConcurrencyWhile(async () => {
        const { stale } = await resumeContainer(
          c,
          engineIdleMs(env),
          c.images.engine,
        );
        // A deploy changed the engine: a call starts the new one once nothing runs on the old
        // (send, staleStop).
        if (stale) this.staleSince = Date.now();
      });
  }

  override async fetch(req: Request): Promise<Response> {
    try {
      return await this.route(req);
    } catch (e) {
      // A grant only githost signs: refusing one is githost's fault, whoever was reading.
      if (
        e instanceof HttpError &&
        (e.status === 401 || e.type?.startsWith("grant-") === true)
      )
        console.warn(
          failureLine(
            `engine: refused a grant at ${new URL(req.url).pathname}: ${e.type ?? ""}`,
            e,
          ),
        );
      return toHttpErrorResponse(e);
    }
  }

  /**
   * EngineEgress started a multipart upload under this repository (uploads.ts): the alarm aborts it
   * at `until` unless uploadEnded comes first.
   */
  async ownUpload(key: string, uploadId: string, until: number): Promise<void> {
    this.uploads.build();
    Uploads.ownUpload(this.ctx.storage.sql, key, uploadId, until);
    await this.armUploads();
  }

  /** An upload completed or was aborted: nothing left to abort. */
  uploadEnded(uploadId: string): void {
    if (!this.uploads.built()) return;
    Uploads.forgetUpload(this.ctx.storage.sql, uploadId);
  }

  /** How many uploads this repository's Container has open (tests). */
  ownedUploads(): number {
    if (!this.uploads.built()) return 0;
    return Uploads.ownedUploads(this.ctx.storage.sql);
  }

  /**
   * Abort at most UPLOAD_SWEEP uploads past their deadline at `now`, one R2 call each (one already
   * gone is forgotten too). → when to come back: at once while more are due, else at the next
   * deadline, else never. The alarm's turn; tests call it with a later `now`.
   */
  async sweepUploads(now: number): Promise<number | undefined> {
    const sql = this.ctx.storage.sql;
    if (!this.uploads.built()) return undefined;
    const due = Uploads.dueUploads(sql, now, Uploads.UPLOAD_SWEEP);
    for (const u of due) {
      try {
        await this.env.packs.resumeMultipartUpload(u.key, u.upload_id).abort();
      } catch (e) {
        // Completed or aborted meanwhile, or unknown to R2: nothing left to abort.
        console.log(failureLine(`uploads: ${u.key} (${u.upload_id})`, e));
      }
      Uploads.forgetUpload(sql, u.upload_id);
    }
    if (due.length > 0)
      console.log(
        `uploads: ${String(due.length)} abandoned multipart uploads aborted`,
      );
    if (due.length === Uploads.UPLOAD_SWEEP) return now;
    return Uploads.nextUploadDue(sql);
  }

  /** The Domain's alarm: the uploads' sweep, and a poll of each job due (pollJob). */
  override async alarm(): Promise<void> {
    const now = Date.now();
    const uploads = await this.sweepUploads(now);
    // At most POLLS_PER_TURN polls a turn, the earliest due first; the rest are due at once after.
    const due = this.jobRecords()
      .filter((j) => j.due <= now)
      .sort((a, b) => a.due - b.due)
      .slice(0, POLLS_PER_TURN);
    // A job is kept only for a grant this object served, so it says whose repository this is.
    this.served ??= due[0]?.repo;
    for (const job of due)
      try {
        await this.pollJob(job, now);
      } catch (e) {
        // Its report wasn't sent (the queue refused it): the record stays, and is polled again.
        console.warn(failureLine(`jobs: ${job.jobId} of ${job.repo}`, e));
        if (this.ctx.storage.kv.get<JobRecord>(jobKey(job.jobId)) !== undefined)
          this.ctx.storage.kv.put(jobKey(job.jobId), {
            ...job,
            due: now + pollDelay(job.polls, engineIdleMs(this.env)),
          });
      }
    const dues = this.jobRecords().map((j) => j.due);
    const next = Math.min(uploads ?? Infinity, ...dues);
    if (Number.isFinite(next))
      await this.ctx.storage.setAlarm(alarmAt(next, Date.now()));
  }

  /** The alarm by `at`, unless one is already set sooner. */
  private async armAt(at: number): Promise<void> {
    const set = await this.ctx.storage.getAlarm();
    if (set === null || set > at) await this.ctx.storage.setAlarm(at);
  }

  /** The alarm at the earliest open deadline, unless one is already set sooner. */
  private async armUploads(): Promise<void> {
    const next = Uploads.nextUploadDue(this.ctx.storage.sql);
    if (next === undefined) return;
    const at = alarmAt(next, Date.now());
    const set = await this.ctx.storage.getAlarm();
    if (set === null || set > at) await this.ctx.storage.setAlarm(at);
  }

  protected async route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.method !== "POST")
      throw new HttpError({ status: 405, message: "POST only" });
    const [, first, action] = url.pathname.split("/");
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    switch (first) {
      case "receive-pack":
        return this.receivePack(req, keys);
      case "upload-pack":
        return this.uploadPack(req, keys);
      case "tail":
        return this.tailPack(req, keys);
      case "flight":
        if (action !== "follow")
          throw new HttpError({
            status: 404,
            message: "No such flight action",
          });
        return this.follow(req, keys);
      case "code":
        if (action === undefined || action === "")
          throw new HttpError({ status: 404, message: "No action" });
        return this.inTurn(action, await req.json(), (body) =>
          this.code(action, body, keys),
        );
      case "jobs":
        return action === "look"
          ? this.lookAtJob(await req.json(), keys)
          : this.startJob(await req.json(), keys);
      case "search":
        if (action !== "query")
          throw new HttpError({ status: 404, message: "Not found" });
        return this.inTurn("search", await req.json(), (body) =>
          this.searchQuery(body, keys),
        );
      case "import":
        return this.importPack(await req.json(), keys);
      case "adopt":
        return this.adopt(await req.json(), keys);
      case "logs":
        if (action !== "zip")
          throw new HttpError({ status: 404, message: "Not found" });
        return this.logsZip(await req.json(), keys);
      default:
        throw new HttpError({ status: 404, message: "Not found" });
    }
  }

  /** `work` on `body`: at once, or for a reader who isn't signed in, in their turn (visitor-line.ts). */
  private async inTurn(
    action: string,
    body: unknown,
    work: (body: unknown) => Promise<Response>,
  ): Promise<Response> {
    return Reflect.get(Object(body), "visitor") === true
      ? await this.visitors.take(
          this.ctx.id.name ?? "",
          action,
          Reflect.get(Object(Reflect.get(Object(body), "params")), "limit"),
          () => work(body),
        )
      : await work(body);
  }

  /** `body`'s grant verified for `route`, for this Domain's repository. */
  protected async verified(
    body: unknown,
    keys: IssuerKeys,
    route: string,
  ): Promise<Verified & { grant: string }> {
    const v = await verifyGranted(body, keys, PURPOSES[route] ?? []);
    const grant: unknown =
      typeof body === "object" && body !== null
        ? Reflect.get(body, "grant")
        : undefined;
    if (typeof grant !== "string")
      throw new HttpError({ status: 401, message: "No grant" });
    this.servesGrant(v);
    return { ...v, grant };
  }

  /**
   * Whether this object serves `v`'s grant, thrown if not. A grant serves only its own repository's
   * Domain: another's Container never sees its packs. (A reader serves any repository's reads:
   * engine-reader.ts.)
   */
  protected servesGrant(v: Verified): void {
    if (!isNamed(this.env.EngineDomain, this.ctx.id, v.claim.repo))
      throw new HttpError({
        status: 403,
        type: "grant-repo",
        message: "The grant is for another repository",
      });
    this.served = v.claim.repo;
  }

  /** POST /code/:action: the action's parameters, with the packs and the egress grants added. */
  private async code(
    action: string,
    body: unknown,
    keys: IssuerKeys,
  ): Promise<Response> {
    const v = await this.verified(body, keys, "code");
    const params: unknown =
      typeof body === "object" && body !== null
        ? Reflect.get(body, "params")
        : undefined;
    const own: Record<string, unknown> =
      typeof params === "object" && params !== null ? { ...params } : {};
    const lazy = lazyOf(body, v.scope.keys);
    const sizes = sizesOf(body);
    if (action === "archive") return this.archive(v, own, lazy, sizes);
    if (action === "merge" || action === "make")
      return this.writing(v, action, own, lazy, sizes);
    return this.codeCall(v, action, own, null, lazy, sizes);
  }

  /**
   * POST /code/merge and /code/make: the code actions that write, the merge's or the made object's
   * pack under its `key`. Only on a push grant that writes this repository, for a key under its
   * prefix; the engine checks both again (code.rs), from the `write` this passes and no other code
   * call carries.
   */
  private async writing(
    v: Verified,
    action: "merge" | "make",
    own: Record<string, unknown>,
    lazy: readonly string[],
    sizes: readonly [string, number][],
  ): Promise<Response> {
    const repo = v.claim.repo;
    const key = own["key"];
    if (
      v.claim.purpose !== "push" ||
      v.claim.write !== repo ||
      typeof key !== "string" ||
      !key.startsWith(`${repo}/`)
    )
      throw new HttpError({
        status: 403,
        type: "grant-purpose",
        message:
          "A " +
          action +
          " writes only on a push grant, under its repository's prefix",
      });
    return this.codeCall(v, action, own, repo, lazy, sizes);
  }

  /**
   * The Container's code action, with the packs and the egress grants added, and the prefix it may
   * write: a merge's or a made object's, null for every read. `lazy` are the packs it fills only
   * if the read names an object the others lack (lazyOf). `sizes` (sizesOf): the first read of a repository may be
   * the first call its engine gets, as a fork's is, and it starts at the size that holds the packs.
   */
  private async codeCall(
    v: Verified,
    action: string,
    own: Record<string, unknown>,
    write: string | null,
    lazy: readonly string[],
    sizes: readonly [string, number][],
  ): Promise<Response> {
    const egress = await this.egressFor(v, write !== null);
    const payload = JSON.stringify({
      ...own,
      write,
      repo: v.claim.repo,
      packs: v.scope.keys,
      lazy,
      egress_grants: Object.fromEntries(egress.grants),
    } satisfies Record<string, unknown>);
    const headers = new Headers({ "content-type": "application/json" });
    headers.set("x-githost-egress", egress.token);
    for (const [name, n] of sizes) headers.set(name, String(n));
    return this.forward(
      v,
      `/engine/code/${encodeURIComponent(action)}`,
      headers,
      payload,
    );
  }

  /**
   * POST /search/query: a code search over this repository's own index, under a search grant. The
   * segments must be this repository's (`search/<repo>/`), at most twice SEARCH_MAX_SEGMENTS (a
   * manifest mid-merge), so a query reads a bounded number. The Container reads them through its
   * egress, which are its subrequests, not this one's: here, the one Container call (FORWARD).
   */
  private async searchQuery(
    body: unknown,
    keys: IssuerKeys,
  ): Promise<Response> {
    const v = await this.verified(body, keys, "search");
    const get = (k: string): unknown =>
      typeof body === "object" && body !== null
        ? Reflect.get(body, k)
        : undefined;
    const commit = get("commit");
    const segments = get("segments");
    const q = get("q");
    const page = get("page");
    const perPage = get("per_page");
    const repo = v.claim.repo;
    if (
      typeof commit !== "string" ||
      !OID.test(commit) ||
      !strings(segments) ||
      segments.length > 2 * SEARCH_MAX_SEGMENTS ||
      !segments.every(
        (k) => SEGMENT_KEY.test(k) && k.startsWith(`search/${repo}/`),
      ) ||
      typeof q !== "string" ||
      typeof page !== "number" ||
      !Number.isSafeInteger(page) ||
      page < 1 ||
      typeof perPage !== "number" ||
      !Number.isSafeInteger(perPage) ||
      perPage < 1 ||
      perPage > 100
    )
      throw new HttpError({
        status: 400,
        message: "Not a search of this repository",
      });
    const egress = await this.egressFor(v, false);
    const headers = new Headers({
      "content-type": "application/json",
      "x-githost-egress": egress.token,
    });
    return this.forward(
      v,
      "/search/query",
      headers,
      JSON.stringify({
        repos: [{ repo, commit, segments }],
        q,
        page,
        per_page: perPage,
        egress_grants: Object.fromEntries(egress.grants),
      }),
    );
  }

  /**
   * POST /code/archive {commit, format, prefix, head?}: the Container builds the archive into R2
   * under `tmp/` (or names the one it built for this tree and prefix), and this streams it back,
   * with its length. Its object gone (tmp/ expired), it is built once more (`force`). With `head`,
   * only its size: no body. At most 2 forwarded Container calls (each with its packs to forget, and
   * a start: routes.ts FORWARD) and 3 R2 calls (a head each, and the get).
   */
  private async archive(
    v: Verified,
    own: Record<string, unknown>,
    lazy: readonly string[],
    sizes: readonly [string, number][],
  ): Promise<Response> {
    const { head, ...params } = own;
    const commit = params.commit;
    const format = params.format;
    for (const force of [false, true]) {
      const built = await this.codeCall(
        v,
        "archive",
        { ...params, force },
        null,
        lazy,
        sizes,
      );
      if (!built.ok) return built;
      const a: unknown = await built.json();
      const key: unknown =
        typeof a === "object" && a !== null ? Reflect.get(a, "key") : undefined;
      if (
        typeof key !== "string" ||
        !validPackKey(key) ||
        key.slice(0, key.indexOf("/")) !== v.claim.repo
      )
        throw new HttpError({
          status: 502,
          message: "The engine named no archive of this repository",
        });
      const obj = await this.env.packs.head(packKey(key));
      if (obj === null) continue;
      const headers = new Headers({
        "content-type":
          format === "zip" ? "application/zip" : "application/x-gzip",
        "x-githost-size": String(obj.size),
        "x-githost-oid": typeof commit === "string" ? commit : "",
        etag: `"${key.slice(key.lastIndexOf("/") + 1)}"`,
      });
      if (head === true) return new Response(null, { headers });
      // Read in 1 MiB steps (packstore.ts readWhole): R2 bodies arrive in small chunks, and each
      // would cross every later hop on its own (#104). The length is kept.
      const { readable, writable } = new FixedLengthStream(obj.size);
      void readWhole(this.env.packs, key)
        .pipeTo(writable)
        .catch(() => undefined);
      return new Response(readable, { headers });
    }
    return Response.json({ error: "archive unavailable" }, { status: 503 });
  }

  /**
   * POST /jobs (JobRequest): a repack, scan or rewrite, accepted at once (202) and run against the
   * Container's own route (main.rs repack, reclaim.rs scan and rewrite) as a call in flight, so
   * the Container stays up and a stop waits for it. Its end, success or failure, goes to repo as a
   * PackJobReport on githost-pack-jobs. The start can be lost after
   * the answer (a reset, a deploy): the alarm finds that out in under a minute (missed). A job grant
   * that writes its own repository only.
   */
  private async startJob(body: unknown, keys: IssuerKeys): Promise<Response> {
    const v = await this.verified(body, keys, "jobs");
    if (v.claim.write !== v.claim.repo)
      throw new HttpError({
        status: 403,
        type: "grant-purpose",
        message: "A job writes only under its repository's prefix",
      });
    const r: unknown = body;
    const jobId: unknown =
      typeof r === "object" && r !== null
        ? Reflect.get(r, "job_id")
        : undefined;
    if (typeof jobId !== "string" || !JOB_ID.test(jobId))
      throw new HttpError({ status: 400, message: "No job_id" });
    const job = jobOf(
      typeof r === "object" && r !== null ? Reflect.get(r, "job") : undefined,
      v,
    );
    const egress = await this.egressFor(v, true);
    const headers = new Headers({
      "content-type": "application/json",
      "x-githost-egress": egress.token,
      "x-githost-egress-grants": [...egress.grants]
        .map(([p, g]) => `${p}:${g}`)
        .join(","),
    });
    /** The job's packs as RepoDomain counted them: what a cover's flight is admitted by before its fill. */
    const counts = { objects: 0, bytes: 0 };
    for (const [name, field] of [
      [OBJECTS, "objects"],
      [BYTES, "bytes"],
    ] as const) {
      const n: unknown =
        typeof r === "object" && r !== null ? Reflect.get(r, field) : undefined;
      if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) {
        headers.set(name, String(n));
        counts[field] = n;
      }
    }
    // This object holds its call through the job (runJob), so a rewrite answers when it ends
    // (reclaim.rs `wait`), not after its first seconds with a 202.
    const native =
      job.kind === "repack"
        ? {
            body: {
              merge: job.merge,
              key: job.key,
              packs: v.scope.keys,
              apart: job.apart,
              readable: job.readable,
            },
          }
        : job.kind === "index"
          ? {
              body: {
                packs: v.scope.keys,
                target: job.target,
                base: job.base,
                segments: job.segments,
                prefix: job.prefix,
              },
            }
          : job.kind === "scan" || job.kind === "check"
            ? {
                body: {
                  packs: v.scope.keys,
                  ...splitBody(job),
                  ...(job.kind === "scan" ? { reach: job.reach } : {}),
                },
                roots: job.roots,
              }
            : job.kind === "reaches"
              ? {
                  body: {
                    packs: v.scope.keys,
                    commit: job.commit,
                    files: job.files,
                  },
                  rootsKey: job.rootsKey,
                }
              : job.kind === "cover"
                ? {
                    body: {
                      packs: v.scope.keys,
                      key: job.key,
                      ...(job.index === true ? { index: true } : {}),
                      ...(job.beyond === undefined
                        ? {}
                        : { haves: [job.beyond.tip], exclude: job.beyond.key }),
                      // With the packs' counts, so the engine begins the flight (and its
                      // followers hear it) before it fills them (cover.rs flown).
                      ...(job.flight === undefined
                        ? {}
                        : { flight: { ...job.flight, ...counts } }),
                    },
                    rootsKey: job.rootsKey,
                  }
                : job.kind === "mirror"
                  ? {
                      body: { packs: v.scope.keys, refs: job.refs },
                      mirror: job,
                    }
                  : job.kind === "fetch"
                    ? {
                        body: {
                          packs: v.scope.keys,
                          remote: this.githubRemote(job, jobId),
                          key: job.key,
                          maxBytes: job.maxBytes,
                          seconds: job.seconds,
                          coming: job.coming,
                          tokens_allow: job.tokens.allow,
                          tokens_report: job.tokens.report,
                          pulls: job.pulls,
                        },
                        fetch: job,
                      }
                    : {
                        body: {
                          packs: v.scope.keys,
                          pack: job.pack,
                          key: job.key,
                          extra: job.extra,
                          kept: job.kept,
                          extra_kept: job.extraKept,
                          ...splitBody(job),
                          wait: true,
                        },
                        roots: job.roots,
                      };
    const kv = this.ctx.storage.kv;
    // A start repeated (repo's lost answer): the job runs once, and is answered the same.
    if (kv.get<JobRecord>(jobKey(jobId)) === undefined) {
      const now = Date.now();
      const bytes: unknown =
        typeof r === "object" && r !== null
          ? Reflect.get(r, "bytes")
          : undefined;
      const record: JobRecord = {
        jobId,
        repo: v.claim.repo,
        kind: job.kind,
        startedAt: now,
        // From the Sizing repo worked its own deadline out from (jobDeadlineMs), so this one is no
        // earlier: it may be later, by the time the start took to arrive.
        deadline: now + jobDeadlineMs(typeof bytes === "number" ? bytes : 0),
        launched: false,
        polls: 0,
        due: now + LAUNCH_LOOK_MS,
        // What its report says it was given, so the Repo can hold it to what it sent (RootsRead).
        ...("roots" in native
          ? {
              roots: {
                key: native.roots.key,
                count: native.roots.count,
                digest: await rootsDigest(native.roots),
              } satisfies RootsRead,
            }
          : {}),
      };
      kv.put(jobKey(jobId), record);
      await this.armAt(record.due);
      this.ctx.waitUntil(this.launch(v, record, headers, native));
    }
    // The forget list is retired when the job runs, after this answer: nothing is confirmed yet.
    return Response.json(
      { job_id: jobId, forgotten: [] } satisfies JobAccepted,
      { status: 202 },
    );
  }

  /**
   * Start the job on the engine (`x-githost-job`: jobs.rs runs it and keeps its answer by id): a
   * short call, answered 202 once it runs. Then the alarm polls it (pollJob). Never a throw: a
   * start refused or failed is the job's report.
   */
  private async launch(
    v: Verified,
    record: JobRecord,
    headers: Headers,
    native: {
      body: Record<string, unknown>;
      rootsKey?: string | undefined;
      roots?: JobRoots | undefined;
      mirror?: Extract<Job, { kind: "mirror" }> | undefined;
      fetch?: Extract<Job, { kind: "fetch" }> | undefined;
    },
  ): Promise<void> {
    const { kind } = record;
    // Kept beside the job until it ends, which reports it in place of what the engine said.
    const fault = (e: Error): void =>
      this.ctx.storage.kv.put(jobFaultKey(record.jobId), e.message);
    try {
      const roots: RootsFrom | undefined =
        native.roots ??
        (native.rootsKey === undefined ? undefined : { key: native.rootsKey });
      if (native.fetch !== undefined)
        await this.openGithub(record, native.fetch.repoId);
      const body =
        native.mirror !== undefined
          ? JSON.stringify({
              ...native.body,
              ...(await this.armMirror(record, native.mirror)),
            })
          : roots !== undefined
            ? await withRoots(this.env.packs, native.body, roots, fault)
            : JSON.stringify(native.body);
      // The index build is the engine's search route (search.rs), the others its own.
      const path = kind === "index" ? "/search/index" : `/${kind}`;
      headers.set("x-githost-job", record.jobId);
      const res = await this.forward(v, path, headers, body);
      const value: unknown = await res.json();
      if (res.status !== 202) {
        await this.endJob(record, {
          ok: false,
          error: errorOf(value, res.status),
        });
        return;
      }
      const now = Date.now();
      // Ended meanwhile (reported by a poll that found it lost): nothing to put back.
      const stored = this.ctx.storage.kv.get<JobRecord>(jobKey(record.jobId));
      if (stored === undefined) return;
      // As stored: a mirror's door is on it.
      const launched: JobRecord = {
        ...stored,
        launched: true,
        due: now + pollDelay(0, engineIdleMs(this.env)),
      };
      this.ctx.storage.kv.put(jobKey(record.jobId), launched);
      await this.armAt(launched.due);
    } catch (e) {
      await this.endJob(record, {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  /**
   * A mirror's door, open for its push: the Container's plain HTTP to the remote's host goes to the key
   * door (KeyDoor, upgraded to HTTPS there), with a stand-in for the mirror's key in place of the key.
   * Recorded on the job first, so its end closes it whatever happens between. Its body's remote and stand-in.
   */
  private async armMirror(
    record: JobRecord,
    job: Extract<Job, { kind: "mirror" }>,
  ): Promise<Record<string, unknown>> {
    const c = this.container();
    const opens = this.env.KEYS_PRIVATE_KEYS;
    // A native engine has nothing between it and the internet: no door, so no key, so no push.
    if (c === undefined)
      throw new Error(
        "a mirror pushes only from a Container, through the key door",
      );
    if (opens === undefined || opens.trim() === "")
      throw new Error("no keys can be opened here, so the mirror can't push");
    const to = job.privateRemote ?? job.remote;
    if (to === undefined) throw new Error("the mirror has nowhere to push");
    const { host, path } = to;
    const caller = { kind: "mirror", repoId: job.repoId } as const;
    const keys = await AgentKeys.keysFor(
      opens,
      caller,
      AgentKeys.listedKeys([job.key]),
      new Set(),
    );
    const standIns = keys.hosts.get(host);
    const standIn = keys.env[job.key.name];
    if (standIns === undefined || standIn === undefined)
      throw new Error("the mirror's key can't go to " + host);
    this.ctx.storage.kv.put(jobKey(record.jobId), {
      ...record,
      door: { host, repoId: job.repoId },
    });
    await c.interceptOutboundHttp(
      host,
      AgentKeys.keyDoor(this.ctx.exports, {
        caller,
        host,
        standIns,
        upgrade: true,
      }),
    );
    const address = `http://${host}/${path}.git`;
    // Named as the job names it: a Container a release behind finds no remote, and fails.
    return job.privateRemote === undefined
      ? { remote: address, standIn }
      : { privateRemote: address, standIn };
  }

  /** What the engine asks for `job`'s project: github.com, which is intercepted, or the door itself where no Container runs. */
  private githubRemote(
    job: Extract<Job, { kind: "fetch" }>,
    jobId: string,
  ): string {
    const door = this.env.GITHUB_DOOR ?? "";
    return this.container() === undefined && door !== ""
      ? `${door}/r${String(job.repoId)}/${jobId}/${job.repository}.git`
      : `http://${GithubDoor.HOST}/${job.repository}.git`;
  }

  /**
   * The way to github.com open for a fetch: the Container's plain HTTP there goes to GithubFetchDoor, which asks the
   * repository about each call. Recorded on the job first, as a mirror's is.
   */
  private async openGithub(record: JobRecord, repoId: number): Promise<void> {
    const c = this.container();
    if (c === undefined) {
      // A native engine has nothing between it and the internet, and speaks no HTTPS itself: only a githost served
      // locally has a way to the same door for it (githubRemote).
      if ((this.env.GITHUB_DOOR ?? "") === "")
        throw new Error("a project is fetched only from a Container");
      return;
    }
    this.ctx.storage.kv.put(jobKey(record.jobId), {
      ...record,
      door: { host: GithubDoor.HOST, repoId },
    });
    const props: GithubDoor.Props = { repoId, jobId: record.jobId };
    await c.interceptOutboundHttp(
      GithubDoor.HOST,
      AgentKeys.doorOf(this.ctx.exports, "GithubFetchDoor", props),
    );
  }

  /**
   * POST /jobs/look (JobLookRequest): how far a job is, as its engine says, and with `stop`, have it end: its report
   * then says it was stopped. A job grant for this repository only. Never starts a Container.
   */
  private async lookAtJob(body: unknown, keys: IssuerKeys): Promise<Response> {
    const v = await this.verified(body, keys, "jobs");
    const jobId: unknown = Reflect.get(Object(body), "job_id");
    if (typeof jobId !== "string" || !JOB_ID.test(jobId))
      throw new HttpError({ status: 400, message: "No job_id" });
    const c = this.container();
    const none: JobLook = { running: false, progress: null, ended: false };
    if (
      this.ctx.storage.kv.get<JobRecord>(jobKey(jobId)) === undefined ||
      (c !== undefined && !c.running)
    )
      return Response.json(none);
    const res = await this.send(
      `/repos/${v.claim.repo}/job`,
      new Headers({
        "x-githost-secret": await engineInbound(
          engineSecrets(this.env.SERVICE_KEYS),
        ),
        "content-type": "application/json",
      }),
      JSON.stringify({
        id: jobId,
        ...(Reflect.get(Object(body), "stop") === true ? { stop: true } : {}),
      }),
    );
    const said: unknown = await res.json();
    if (res.status !== 202)
      return Response.json({
        ...none,
        ended: res.status === 200,
      } satisfies JobLook);
    const progress: unknown = Reflect.get(Object(said), "progress") ?? null;
    return Response.json({ running: true, progress, ended: false });
  }

  /** A mirror's or a fetch's door closed: the host's calls refused from now on (an intercept can't be removed). */
  private async closeDoor(door: NonNullable<JobRecord["door"]>): Promise<void> {
    const c = this.container();
    if (c?.running !== true) return;
    try {
      await c.interceptOutboundHttp(
        door.host,
        AgentKeys.keyDoor(this.ctx.exports, {
          caller: { kind: "mirror", repoId: door.repoId },
          host: door.host,
          standIns: [],
        }),
      );
    } catch (e) {
      console.error(
        failureLine(`jobs: the door to ${door.host} wasn't closed`, e),
      );
    }
  }

  /**
   * One poll of a job due at `now`: collected and reported when it has ended; reported as failed
   * when the engine lost it (a Container stopped or restarted: 404, or none running) or it's past
   * repo's deadline; else polled again, later. A poll never starts a Container.
   */
  private async pollJob(record: JobRecord, now: number): Promise<void> {
    if (now > deadlineOf(record)) {
      await this.endJob(record, {
        ok: false,
        error: "past the job's deadline",
      });
      return;
    }
    if (!record.launched && now > record.startedAt + LAUNCH_MS) {
      await this.endJob(record, { ok: false, error: "the job never started" });
      return;
    }
    const c = this.container();
    // Its start may be waiting for a stop to end, or for the Container to come up: not lost by that.
    if (!record.launched && this.isStopping()) {
      this.ctx.storage.kv.put(jobKey(record.jobId), {
        ...record,
        due: now + LAUNCH_LOOK_MS,
      });
      return;
    }
    if (c !== undefined && !c.running) {
      if (!record.launched) {
        await this.missed(record, now);
        return;
      }
      await this.endJob(record, {
        ok: false,
        error: JOB_LOST.stopped,
      });
      return;
    }
    let collected: { status: number; answer: unknown } | undefined;
    let { launched } = record;
    try {
      const res = await this.send(
        `/repos/${record.repo}/job`,
        new Headers({
          "x-githost-secret": await engineInbound(
            engineSecrets(this.env.SERVICE_KEYS),
          ),
          "content-type": "application/json",
        }),
        JSON.stringify({ id: record.jobId }),
      );
      const value: unknown = await res.json();
      if (res.status === 404 && !record.launched) {
        await this.missed(record, now);
        return;
      }
      if (res.status === 404) {
        await this.endJob(record, {
          ok: false,
          error: JOB_LOST.restarted,
        });
        return;
      }
      // The engine has it, whatever became of the answer to its start.
      if (res.status === 200 || res.status === 202) launched = true;
      if (res.status === 200 && typeof value === "object" && value !== null)
        collected = {
          status: Number(Reflect.get(value, "status")),
          answer: Reflect.get(value, "answer"),
        };
    } catch (e) {
      console.warn(
        failureLine(`jobs: ${record.jobId} of ${record.repo}: poll failed`, e),
      );
    }
    if (collected === undefined) {
      // Running, or the poll failed: again later, bounded by the deadline.
      // Its start may have been answered while this poll was out: never taken back.
      const stored = this.ctx.storage.kv.get<JobRecord>(jobKey(record.jobId));
      if (stored === undefined) return;
      const polls = record.polls + 1;
      this.ctx.storage.kv.put(jobKey(record.jobId), {
        ...stored,
        launched: launched || stored.launched,
        polls,
        due: now + pollDelay(polls, engineIdleMs(this.env)),
      });
      return;
    }
    await this.endJob(
      record,
      collected.status < 200 || collected.status >= 300
        ? { ok: false, error: errorOf(collected.answer, collected.status) }
        : jobResult(record.kind, collected.answer),
    );
  }

  /**
   * A look found that the engine doesn't have a job whose start hasn't been answered. One such look
   * may only have come before the start did; LAUNCH_MISSES of them, and the start is lost.
   */
  private async missed(record: JobRecord, now: number): Promise<void> {
    const stored = this.ctx.storage.kv.get<JobRecord>(jobKey(record.jobId));
    // Answered or ended while the look was out.
    if (stored === undefined || stored.launched) return;
    const misses = (stored.misses ?? 0) + 1;
    if (misses >= LAUNCH_MISSES) {
      await this.endJob(stored, { ok: false, error: JOB_LOST.start });
      return;
    }
    this.ctx.storage.kv.put(jobKey(record.jobId), {
      ...stored,
      misses,
      due: now + LAUNCH_LOOK_MS,
    });
  }

  /**
   * A job's end: reported on githost-pack-jobs, then forgotten, and a restart held for it goes. A
   * send that fails leaves the record for the alarm's next poll, so the report isn't lost; repo
   * checks each report against its pack_jobs row, so one sent twice is harmless.
   */
  private async endJob(
    record: JobRecord,
    result: PackJobReport["result"],
  ): Promise<void> {
    const recorded = this.ctx.storage.kv.get<JobRecord>(jobKey(record.jobId));
    const roots = recorded?.roots ?? record.roots;
    // Its body cut short by its roots' check (withRoots): the check's reason, not the engine's.
    const fault = this.ctx.storage.kv.get<string>(jobFaultKey(record.jobId));
    const report: PackJobReport = {
      repo: record.repo,
      job_id: record.jobId,
      kind: record.kind,
      ...(roots === undefined ? {} : { roots }),
      result:
        fault !== undefined && !result.ok
          ? { ok: false, error: fault }
          : result,
    };
    // The record as stored, which says whether a door was opened for it.
    const door =
      this.ctx.storage.kv.get<JobRecord>(jobKey(record.jobId))?.door ??
      record.door;
    if (door !== undefined) await this.closeDoor(door);
    const whole = JSON.stringify(report);
    if (new TextEncoder().encode(whole).byteLength <= REPORT_INLINE_MAX)
      await this.env.PackJobQueue.send(report);
    else {
      // Too large for a message: stored, and the message says where (repo's consumer reads it back).
      const stored = reportKey(record.repo, record.jobId);
      await this.env.packs.put(stored, whole, {
        httpMetadata: { contentType: "application/json" },
      });
      const pointer: StoredPackJobReport = {
        repo: record.repo,
        job_id: record.jobId,
        kind: record.kind,
        stored,
      };
      await this.env.PackJobQueue.send(pointer);
    }
    this.ctx.storage.kv.delete(jobKey(record.jobId));
    // Few jobs have one, and deleting a key that isn't there is billed as a write. Read again: the
    // roots' check may have failed while the report was sent.
    if (this.ctx.storage.kv.get(jobFaultKey(record.jobId)) !== undefined)
      this.ctx.storage.kv.delete(jobFaultKey(record.jobId));
    // The last job ended: a restart held for it goes now.
    if (this.jobRecords().length === 0 && this.restartHeld !== null) {
      const { timer, why } = this.restartHeld;
      clearTimeout(timer);
      this.restartHeld = null;
      const c = this.container();
      if (c?.running === true) this.stop(c, why);
    }
  }

  /** The jobs running, as recorded. */
  private jobRecords(): JobRecord[] {
    return Array.from(
      this.ctx.storage.kv.list<JobRecord>({ prefix: "job:" }),
      ([, job]) => job,
    );
  }

  /** POST /receive-pack: framed (ReceiveHead, then the pack bytes after the command list). */
  private async receivePack(req: Request, keys: IssuerKeys): Promise<Response> {
    if (req.body === null)
      throw new HttpError({ status: 400, message: "No body" });
    const { head, rest } = await readFramed(req.body);
    const v = await this.verified(head, keys, "receive-pack");
    const h = head as ReceiveHead;
    if (v.claim.write !== v.claim.repo || !h.key.startsWith(`${v.claim.repo}/`))
      throw new HttpError({
        status: 403,
        type: "grant-purpose",
        message: "A push writes only under its repository's prefix",
      });
    const egress = await this.egressFor(v, true);
    const headers = new Headers({
      "x-githost-framed": "1",
      "x-githost-parse": "1",
      "x-githost-key": h.key,
      [OBJECTS]: String(h.objects),
      [BYTES]: String(h.bytes),
      "x-githost-egress": egress.token,
    });
    if (h.head !== null)
      headers.set("x-githost-head", `${h.head.ref} ${h.head.oid}`);
    if (h.hooks !== null)
      headers.set(
        "x-githost-hooks",
        encodeURIComponent(JSON.stringify(h.hooks)),
      );
    if (h.pathGrant !== null)
      headers.set(
        "x-githost-paths",
        encodeURIComponent(JSON.stringify(h.pathGrant)),
      );
    if (Reflect.get(Object(head), "stored") === true)
      headers.set("x-githost-stored", "1");
    const body = joined(
      [
        nativeHead(
          v.scope.keys,
          egress.grants,
          undefined,
          tokensRuleOf(Reflect.get(Object(head), "tokens")),
        ),
        commandList(h.commands),
      ],
      rest,
    );
    return this.forward(v, "/receive-pack", headers, body);
  }

  /**
   * POST /import (ImportRequest): an uploaded pack or bundle, checked and stored like a push's.
   * Only a push grant that writes this repository, for a pack key and an upload under its prefix.
   */
  private async importPack(body: unknown, keys: IssuerKeys): Promise<Response> {
    const v = await this.verified(body, keys, "import");
    const field = (name: string): unknown =>
      typeof body === "object" && body !== null
        ? Reflect.get(body, name)
        : undefined;
    const repo = v.claim.repo;
    const key = field("key");
    const object = field("object");
    const size = field("size");
    const tips = field("tips");
    if (
      v.claim.write !== repo ||
      typeof key !== "string" ||
      !key.startsWith(`${repo}/`) ||
      typeof object !== "string" ||
      !object.startsWith(`${repo}/`)
    )
      throw new HttpError({
        status: 403,
        type: "grant-purpose",
        message: "An import writes only under its repository's prefix",
      });
    if (
      !Array.isArray(tips) ||
      !tips.every((t): t is string => typeof t === "string")
    )
      throw new HttpError({ status: 400, message: "tips must be ids" });
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0)
      throw new HttpError({ status: 400, message: "size must be its bytes" });
    const egress = await this.egressFor(v, true);
    const headers = new Headers({
      "content-type": "application/json",
      "x-githost-egress": egress.token,
      "x-githost-egress-grants": [...egress.grants]
        .map(([p, g]) => `${p}:${g}`)
        .join(","),
    });
    for (const [name, n] of sizesOf(body)) headers.set(name, String(n));
    // The repository's own facts for the checks a push gets (ImportRequest), passed on as the
    // native import takes them: the strings receive-pack's headers carry. A malformed one is the
    // caller's bug: refused, never dropped (dropping it would pass the import unchecked).
    const strings = (n: number) => (x: unknown) =>
      Array.isArray(x) &&
      x.length === n &&
      x.every((y) => typeof y === "string");
    const updates = field("updates") ?? null;
    const current = field("current") ?? [];
    const head = field("head") ?? null;
    const pathGrant = field("pathGrant") ?? null;
    const tokens = tokensRuleOf(field("tokens"));
    const readable = readableOf(field("readable"), repo, new Set(v.scope.keys));
    if (typeof readable === "string")
      throw new HttpError({
        status: 400,
        message: `An import's ${readable}`,
      });
    if (
      !(
        updates === null ||
        (Array.isArray(updates) && updates.every(strings(3)))
      ) ||
      !(Array.isArray(current) && current.every(strings(2))) ||
      !(
        head === null ||
        (typeof head === "object" &&
          typeof Reflect.get(head, "ref") === "string" &&
          typeof Reflect.get(head, "oid") === "string")
      ) ||
      !(pathGrant === null || typeof pathGrant === "object")
    )
      throw new HttpError({
        status: 400,
        message:
          "updates, current, head and pathGrant must be as ImportRequest gives them",
      });
    return this.forward(
      v,
      "/import",
      headers,
      JSON.stringify({
        object,
        size,
        key,
        packs: v.scope.keys,
        readable,
        tips,
        updates,
        current,
        ...(head !== null
          ? {
              head: `${String(Reflect.get(head, "ref"))} ${String(Reflect.get(head, "oid"))}`,
            }
          : {}),
        ...(pathGrant !== null
          ? { paths: encodeURIComponent(JSON.stringify(pathGrant)) }
          : {}),
        ...(tokens !== undefined
          ? { tokens_allow: tokens.allow, tokens_report: tokens.report }
          : {}),
      }),
    );
  }

  /**
   * POST /adopt: what `head` reaches in another repository of the network (`source`, its live packs
   * `from`) and this one's tips (`have`) don't, stored as one pack at `key` (forks.rs adopt). On a
   * push grant that writes this repository, for a key under its prefix; the grant's scope reads
   * the source's packs (`from` among its keys), so its egress reaches them. The source may list
   * packs of the target's that the target has since repacked: those are read as the source's.
   */
  private async adopt(body: unknown, keys: IssuerKeys): Promise<Response> {
    const v = await this.verified(body, keys, "adopt");
    const field = (name: string): unknown =>
      typeof body === "object" && body !== null
        ? Reflect.get(body, name)
        : undefined;
    const repo = v.claim.repo;
    const strings = (x: unknown): x is string[] =>
      Array.isArray(x) && x.every((s) => typeof s === "string");
    const key = field("key");
    const source = field("source");
    const from = field("from");
    const head = field("head");
    const have = field("have");
    const ancestor = field("ancestor") ?? null;
    const maxBytes = field("maxBytes");
    const fresh = field("fresh");
    if (
      v.claim.write !== repo ||
      typeof key !== "string" ||
      !key.startsWith(`${repo}/`)
    )
      throw new HttpError({
        status: 403,
        type: "grant-purpose",
        message: "An adopt writes only under its repository's prefix",
      });
    if (
      typeof source !== "string" ||
      source === repo ||
      !strings(from) ||
      // The grant's keys decide what's read; `source` only names whose cache to look in first. A
      // fork of a fork lists packs of every repository above it, and may have none of its own.
      !from.every((k) => v.scope.keys.includes(k))
    )
      throw new HttpError({
        status: 403,
        type: "grant-scope",
        message: "An adopt reads only the source packs its grant names",
      });
    if (
      !strings(head) ||
      head.length === 0 ||
      !strings(have) ||
      (ancestor !== null && typeof ancestor !== "string") ||
      (maxBytes !== undefined &&
        (typeof maxBytes !== "number" ||
          !Number.isSafeInteger(maxBytes) ||
          maxBytes < 0)) ||
      (fresh !== undefined && !isFreshCommit(fresh))
    )
      throw new HttpError({
        status: 400,
        message:
          "adopt takes {source, from, head, have, ancestor?, key, maxBytes?, fresh?: {name, email, time, message}}",
      });
    const egress = await this.egressFor(v, true);
    const headers = new Headers({
      "content-type": "application/json",
      "x-githost-egress": egress.token,
    });
    return this.forward(
      v,
      "/adopt",
      headers,
      JSON.stringify({
        source,
        from,
        packs: v.scope.keys.filter((k) => !from.includes(k)),
        head,
        have,
        ancestor,
        key,
        maxBytes,
        fresh,
        egress_grants: Object.fromEntries(egress.grants),
      }),
    );
  }

  /**
   * POST /logs/zip (LogsZipRequest): a run attempt's logs as one ZIP, which the Container builds
   * (logzip.rs), reading each job's log through its egress, one request each, and writing the ZIP
   * to R2 as it reads. Only on a `log` grant that writes this repository and names exactly the
   * ZIP's key and its jobs' logs (logs.ts zipOf); the egress opens each of those keys by a grant
   * of its own, minted here for this call, and no other CI key. 1 Container call.
   */
  private async logsZip(body: unknown, keys: IssuerKeys): Promise<Response> {
    const v = await this.verified(body, keys, "logs-zip");
    const plan = zipOf(v, body);
    const egress = await this.egressFor(v, true);
    const grants = await mintKeyGrants(
      engineSecrets(this.env.SERVICE_KEYS),
      egress.token,
      [plan.key, ...plan.jobs.map((j) => j.key)],
    );
    const headers = new Headers({
      "content-type": "application/json",
      "x-githost-egress": egress.token,
    });
    return this.forward(
      v,
      "/logs-zip",
      headers,
      JSON.stringify({
        key: plan.key,
        jobs: plan.jobs,
        egress_grants: Object.fromEntries(grants),
      }),
    );
  }

  /** POST /upload-pack: framed (UploadPackHead, then the client's request, untouched). */
  protected async uploadPack(
    req: Request,
    keys: IssuerKeys,
  ): Promise<Response> {
    if (req.body === null)
      throw new HttpError({ status: 400, message: "No body" });
    const { head, rest } = await readFramed(req.body);
    const v = await this.verified(head, keys, "upload-pack");
    return await this.uploadPackVerified(v, head as UploadPackHead, rest, req);
  }

  /**
   * POST /tail (TailRequest): a clone's tail beyond its cover, built by the engine from the grant's
   * packs alone, less what the named covers' indexes list (tail.rs). Its answer, the pack or the
   * engine's refusal, passed back as it is.
   */
  protected async tailPack(req: Request, keys: IssuerKeys): Promise<Response> {
    const body: unknown = await req.json();
    const v = await this.verified(body, keys, "tail");
    const field = (name: string): unknown =>
      typeof body === "object" && body !== null
        ? Reflect.get(body, name)
        : undefined;
    const oids = (name: string, most: number): string[] => {
      const x = field(name);
      if (!isOids(x) || x.length > most)
        throw new HttpError({
          status: 400,
          message: `A tail's ${name} are at most ${String(most)} object ids`,
        });
      return x;
    };
    const wants = oids("wants", MAX_TAIL_OIDS);
    const haves = oids("haves", MAX_TAIL_OIDS);
    const exclude = field("exclude");
    const cover = new RegExp(`^${v.claim.repo}/cover-[A-Za-z0-9-]+\\.pack$`);
    if (
      !Array.isArray(exclude) ||
      exclude.length < 1 ||
      exclude.length > 2 ||
      !exclude.every((k) => typeof k === "string" && cover.test(k))
    )
      throw new HttpError({
        status: 400,
        message:
          "A tail is built beyond one or two of this repository's covers",
      });
    const most = field("most");
    if (
      most !== undefined &&
      (typeof most !== "number" || !Number.isSafeInteger(most) || most < 0)
    )
      throw new HttpError({
        status: 400,
        message: "A tail's most is a number of bytes",
      });
    const egress = await this.egressFor(v, false);
    const headers = new Headers({
      "content-type": "application/json",
      "x-githost-egress": egress.token,
    });
    for (const [k, val] of Object.entries(this.waitHeaders(v, req)))
      headers.set(k, val);
    return this.forward(
      v,
      "/tail",
      headers,
      JSON.stringify({
        packs: v.scope.keys,
        wants,
        haves,
        exclude,
        most,
        egress_grants: Object.fromEntries(egress.grants),
      }),
    );
  }

  /** What else its Container's environment says: nothing for a repository's own engine. */
  protected containerEnv(): Record<string, string> {
    return {};
  }

  /**
   * POST /flight/follow: framed (UploadPackHead, then `{hash, from}`), under the grant the
   * upload-pack carried. The engine answers from its own flight registry: its NDJSON events as
   * they come, or a 404 when it has no such flight. Only part numbers pass through here, never a
   * pack's bytes, so a reset of this object cuts a follow the caller opens again, not a clone.
   */
  protected async follow(req: Request, keys: IssuerKeys): Promise<Response> {
    if (req.body === null)
      throw new HttpError({ status: 400, message: "No body" });
    const { head, rest } = await readFramed(req.body);
    const v = await this.verified(head, keys, "follow");
    sayWhenLeft(req, `engine: follow ${v.claim.repo}`);
    const asked = await smallJson(rest, FOLLOW_ASK_BYTES);
    const hash: unknown = Reflect.get(Object(asked), "hash");
    const from: unknown = Reflect.get(Object(asked), "from");
    const wait: unknown = Reflect.get(Object(asked), "wait");
    if (
      (wait !== undefined && wait !== true) ||
      typeof hash !== "string" ||
      !/^[0-9a-f]{64}$/.test(hash) ||
      typeof from !== "number" ||
      !Number.isSafeInteger(from) ||
      from < 0 ||
      from >= PARTS_MAX
    )
      throw new HttpError({
        status: 400,
        message:
          "A follow names a flight's hash, the part it's from, and whether it waits",
      });
    return this.followVerified(v, hash, from, wait === true, req.signal);
  }

  /**
   * A verified follow, forwarded to the engine: its NDJSON events, or its 404. The engine is let go of as
   * soon as the caller has `left`, and stops a build nobody waits for.
   */
  protected async followVerified(
    v: Verified,
    hash: string,
    from: number,
    wait: boolean,
    left: AbortSignal,
  ): Promise<Response> {
    return this.forward(
      v,
      `/flight/${hash}?follow&from=${String(from)}${wait ? "&wait" : ""}`,
      new Headers(),
      null,
      left,
    );
  }

  /**
   * How long the engine's gate may queue this build (eng-flight): a repository's own engine is
   * always the last choice, nothing spills from it, so it queues rather than answer busy.
   */
  protected waitHeaders(
    _v: Verified & { grant: string },
    _req: Request,
  ): Record<string, string> {
    return { [LAST_CHOICE]: "1" };
  }

  /** An upload-pack whose grant verified: forwarded to the engine. */
  protected async uploadPackVerified(
    v: Verified & { grant: string },
    h: UploadPackHead,
    rest: ReadableStream<Uint8Array> | null,
    req: Request,
  ): Promise<Response> {
    const egress = await this.egressFor(v, false);
    const headers = new Headers({
      "x-githost-framed": "1",
      "x-githost-tags": h.tags.join(","),
      "x-githost-protocol": h.protocol === 2 ? "2" : "0",
      "x-githost-egress": egress.token,
    });
    if (h.deepenNot.length > 0)
      headers.set("x-githost-deepen-not", h.deepenNot.join(","));
    if (h.follow === true) headers.set("x-githost-follow", "1");
    for (const [name, n] of sizesOf(h)) headers.set(name, String(n));
    for (const [k, val] of Object.entries(this.waitHeaders(v, req)))
      headers.set(k, val);
    const body = joined(
      [nativeHead(v.scope.keys, egress.grants, h.readable)],
      rest,
    );
    return this.forward(v, "/upload-pack", headers, body);
  }

  /**
   * The Container's egress credentials for one verified call: `writes`, whether it may write the
   * repository's packs (a push, a job, a merge), or only the tmp/ objects a read builds.
   */
  private async egressFor(
    v: Verified,
    writes: boolean,
  ): Promise<{ token: string; grants: Map<string, string> }> {
    const e = await mintEgress(
      engineSecrets(this.env.SERVICE_KEYS),
      v.claim.repo,
      v.scope.read,
      writes,
    );
    if (e === undefined)
      throw new HttpError({
        status: 400,
        type: "grant-invalid",
        message: "The grant's repository isn't a storage key",
      });
    return e;
  }

  /**
   * One call to the engine: the grant's forget list retired first, once (ToldPacks), then the call itself, under
   * /repos/<repo> for repository actions and as is for /engine/… ones.
   */
  private async forward(
    v: Verified,
    path: string,
    headers: Headers,
    body: BodyInit | ReadableStream<Uint8Array> | null,
    left?: AbortSignal,
  ): Promise<Response> {
    const repo = v.claim.repo;
    const inbound = await engineInbound(engineSecrets(this.env.SERVICE_KEYS));
    headers.set("x-githost-secret", inbound);
    const { forget, keys } = v.scope;
    const untold = this.told.untold(this.starts.runs, forget, keys);
    if (untold.length > 0) {
      const f = await this.send(
        `/repos/${repo}/forget`,
        new Headers({
          "x-githost-secret": inbound,
          "content-type": "application/json",
        }),
        JSON.stringify({ keys: untold, packs: keys }),
      );
      await f.body?.cancel();
      if (!f.ok)
        throw new HttpError({
          status: 502,
          message: `The engine couldn't retire replaced packs (${f.status})`,
        });
      this.told.tell(this.starts.runs, forget);
    }
    const target = path.startsWith("/engine/") ? path : `/repos/${repo}${path}`;
    const res = await this.send(target, headers, body, left);
    const changed = res.headers.get(REACH_CHANGED);
    if (changed !== null) this.tellReachChanged(repo, changed);
    const out = new Headers(res.headers);
    out.set("x-githost-forgotten", JSON.stringify(forget));
    return new Response(res.body, { status: res.status, headers: out });
  }

  /** The last reachable set told of (tellReachChanged): reads that find the same one say it once. */
  private toldReachChanged: string | undefined;

  /**
   * The engine found the repository's reachable set changed: repo hears on githost-pack-jobs and has
   * a new one made (ReachChanged), one queue send for a set, whatever reads find it. The read's own
   * answer doesn't wait for the send; one that fails is sent again by the next read that finds it.
   */
  private tellReachChanged(repo: string, key: string): void {
    if (this.toldReachChanged === key) return;
    this.toldReachChanged = key;
    const told: ReachChanged = { repo, reach_changed: key };
    this.ctx.waitUntil(
      this.env.PackJobQueue.send(told).catch((e: unknown) => {
        console.error(
          failureLine(`engine ${repo}: ${key} changed, not told`, e),
        );
        if (this.toldReachChanged === key) this.toldReachChanged = undefined;
      }),
    );
  }

  // ---- The Container's lifecycle (container.ts, copied), or the native stand-in ----

  /** The largest size this repository has been said to have (engine-size.ts). */
  protected size(): EngineSize {
    return this.ctx.storage.kv.get<EngineSize>("size") ?? {};
  }

  /** The class the running container was started as: kept, since the container outlives this object. */
  private running(): EngineClass {
    const started = this.ctx.storage.kv.get<string>("instance");
    const classes = engineClasses(this.env);
    return classes.find((c) => c.instance === started) ?? classFor({}, classes);
  }

  /** The Container, or undefined where none runs (the native stand-in). */
  private container(): Container | undefined {
    return this.ctx.container;
  }

  /** What this object's Container's egress is told at its start (egress.ts EgressProps). */
  protected egressProps(): EgressProps {
    return { repo: this.ctx.id.name ?? this.served };
  }

  /** One request to the engine: sized, started, counted in flight until its body is read or its caller has `left`. */
  private async send(
    path: string,
    headers: Headers,
    body: BodyInit | ReadableStream<Uint8Array> | null,
    left?: AbortSignal,
  ): Promise<Response> {
    const known = this.size();
    const size = grown(known, headers);
    if (size.objects !== known.objects || size.bytes !== known.bytes)
      this.ctx.storage.kv.put("size", size);
    const c = this.container();
    if (c === undefined) return this.standIn(path, size, headers, body, left);
    // Past the running class's limits (its disk, by bytes): stop it once no call is using it, and
    // this call starts the class that holds the repository.
    const key = this.containerKey();
    if (c.running && outgrown(this.running(), size)) this.stop(c, "outgrown");
    // Started on a key a rotation has since switched from: start it again on the ring's first at the
    // first moment no call is open, which cuts nothing, long before retire (6 h on). One still on the
    // retired key never had such a moment: it's stopped as an outgrown one is, its calls drained
    // first (STOP_WAIT_MS), since nothing can call it otherwise.
    else if (c.running && key.retired) this.stop(c, "its key retired");
    else if (
      c.running &&
      key.old &&
      this.quiesce.idle() &&
      // A polled job (check, reaches, index) runs between calls: wait for it, as the memory
      // restart does, rather than drop it and its disk.
      this.jobRecords().length === 0
    )
      this.stop(c, "a new key");
    // On an engine image a deploy replaced: stopped once nothing runs on it, which this call waits
    // for; until then it serves on, this call too.
    if (c.running && this.staleSince !== undefined && this.stopping === null) {
      const quiet =
        this.quiesce.idle() &&
        this.jobRecords().length === 0 &&
        ((await this.busy(c).catch(() => undefined)) ?? 0) === 0;
      const next = staleStop(this.staleSince, Date.now(), quiet);
      if (next === "now") this.stop(c, "a new image");
      else if (next === "drain") this.restart(c, "a new image");
    }
    // Past half its memory in push bytes (what earlier pushes streamed in, counted now, at this
    // call's start, since no stream touches storage; written each sixteenth, not each push): the
    // memory restart, which this call waits for.
    if (c.running) {
      const limit = restartAfter(this.running());
      if (this.ingested.settle(limit / 16) >= limit) this.restart(c, "memory");
    }
    // A stop in progress (a restart): wait for it, and start the next container after it.
    while (this.stopping !== null) await this.stopping;
    const last = this.lastCall;
    this.lastCall = Date.now();
    // One start, however many calls arrive while the engine comes up (container-start.ts); a start
    // the platform refuses is a 503 with Retry-After.
    await readyOrRefused(this.starts, c, this.plan(c, last));
    // The secret the running Container was started with: derived from the key that was first in the
    // ring then, if the ring still has it.
    headers.set("x-githost-secret", await this.inbound());
    this.quiesce.begin();
    let res: Response;
    try {
      res = await c.getTcpPort(PORT).fetch(`http://engine${path}`, {
        method: "POST",
        headers: withLimit(headers, this.running()),
        body: this.pushBody(path, headers, body),
      });
    } catch (e) {
      // The Container died with this call in it, or a stop cut it (STOP_WAIT_MS passed: an outgrown
      // class, or a key a rotation retired). The next call starts the engine again, so the caller is
      // told to try again, not a 500. A response already streaming when it's cut can't change its
      // status, and ends short.
      this.ended();
      throw engineCut(path, e);
    }
    const needs = countOf(res.headers.get(NEEDS_OBJECTS));
    if (needs !== undefined) {
      // A push past this class's limit, refused before it was indexed: keep the count it needs
      // and stop the container once no other call is using it, so the next start, normally the
      // client's "push again", is the class that holds it.
      const answer = await res.arrayBuffer();
      this.keepNeeds(needs);
      this.stop(c, "a push past its size");
      this.ended();
      return new Response(answer, res);
    }
    if (res.body === null) {
      this.ended();
      return res;
    }
    // The call is in flight until its body has been read: a stop waits for that.
    return new Response(
      untilRead(
        res.body,
        countOf(res.headers.get("content-length")),
        () => this.ended(),
        left,
      ),
      res,
    );
  }

  /**
   * The native engine at ENGINE_URL, sized as a Container would be (no start, no stop), its answer the same
   * kind of stream as a Container's (untilRead): what can't be done with that one fails here too.
   */
  private async standIn(
    path: string,
    size: EngineSize,
    headers: Headers,
    body: BodyInit | ReadableStream<Uint8Array> | null,
    left: AbortSignal | undefined,
  ): Promise<Response> {
    const cls = classFor(size, engineClasses(this.env));
    let res: Response;
    try {
      res = await fetch(`${this.env.ENGINE_URL}${path}`, {
        method: "POST",
        headers: withLimit(headers, cls),
        body,
        ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
      });
    } catch (e) {
      throw engineCut(path, e);
    }
    const needs = countOf(res.headers.get(NEEDS_OBJECTS));
    if (needs !== undefined) this.keepNeeds(needs);
    if (res.body === null) return res;
    return new Response(
      untilRead(
        res.body,
        countOf(res.headers.get("content-length")),
        () => undefined,
        left,
      ),
      res,
    );
  }

  private keepNeeds(needs: number): void {
    const now = this.size();
    this.ctx.storage.kv.put("size", {
      ...now,
      objects: Math.max(needs, now.objects ?? 0),
    });
  }

  /** Whether a stop is under way: read fresh, as one may begin while a call awaits. */
  private isStopping(): boolean {
    return this.stopping !== null;
  }

  /** The running Container's key against the ring now (egress-auth.ts containerKey). */
  private containerKey(): ContainerKey {
    return containerKey(
      this.ctx.storage.kv.get("container-kid"),
      engineSecrets(this.env.SERVICE_KEYS),
    );
  }

  /** GITHOST_ENGINE_SECRET as the running Container holds it: from the key it was started on. */
  private async inbound(): Promise<string> {
    return await engineInbound(
      secretsFrom(
        engineSecrets(this.env.SERVICE_KEYS),
        this.containerKey().kid,
      ),
    );
  }

  /** How this repository's engine starts: sized by its objects and bytes (engine-size.ts). */
  private plan(c: Container, last: number | undefined): StartPlan<Fetcher> {
    const asked = Date.now();
    const secrets = engineSecrets(this.env.SERVICE_KEYS);
    return {
      name: "EngineDomain",
      out: {
        hosts: [EGRESS_HOST],
        // The Container's only way out: EngineEgress, with this repository in its props.
        egress: () => {
          const egress: unknown = Reflect.get(this.ctx.exports, "EngineEgress");
          const props = this.egressProps();
          const fetcher: unknown =
            typeof egress === "function"
              ? Reflect.apply(egress, undefined, [{ props }])
              : egress;
          if (!isFetcher(fetcher))
            throw new Error("EngineDomain: no EngineEgress in ctx.exports");
          return fetcher;
        },
      },
      internet: false,
      options: async () => {
        const image = c.images.engine;
        // The largest class when the size is unknown.
        const cls = classFor(this.size(), engineClasses(this.env));
        this.ctx.storage.kv.put("instance", cls.instance);
        this.ingested.reset();
        this.staleSince = undefined;
        // Which key this Container's secrets come from, for every call to it while it runs.
        const kid = kidOf(secrets[0]);
        if (kid !== undefined) this.ctx.storage.kv.put("container-kid", kid);
        return {
          ...(image !== undefined ? { image } : {}),
          instance: cls.instance,
          // Keys derived from the engine's own ring, never the ring: the Container parses anyone's
          // packs (egress-auth.ts). Its calls out carry each call's egress token instead.
          env: {
            GITHOST_ENGINE_SECRET: await engineInbound(secrets),
            ...this.containerEnv(),
          },
        };
      },
      idleMs: engineIdleMs(this.env),
      healthy: async () =>
        (await c.getTcpPort(PORT).fetch("http://engine/health")).ok,
      // A fixed number of asks, so the subrequests are bounded whatever the start takes.
      waitsMs: HEALTH_WAITS_MS,
      // As any stop: calls that arrive wait for it, and pushes a deploy's old object left streaming
      // through it are waited for, if it can still say it has any (stop, busy).
      end: async () => {
        this.stop(c, "never answering");
        await this.stopping;
      },
      // What a slow read waited for (repo's code-ops.ts logs the read, by the same repository).
      up: (ms, ask) => {
        const before =
          last === undefined
            ? "this object's first"
            : `${String(asked - last)} ms after its last call`;
        console.info(
          `engine: ${this.ctx.id.name ?? "reader"} up ${String(ms)} ms after its start, on ask ${String(ask)}, ${before}`,
        );
      },
    };
  }

  /**
   * A push's body, its bytes counted toward the restart (engine-size.ts `restartAfter`): by its
   * declared length, else as it passes, in memory only (ingest.ts): a call that touches storage
   * while a deploy resets this object is cut, and the next call's start writes the count and
   * restarts if it's due. Other calls' bodies pass as they are.
   */
  private pushBody(
    path: string,
    headers: Headers,
    body: BodyInit | ReadableStream<Uint8Array> | null,
  ): BodyInit | ReadableStream<Uint8Array> | null {
    if (!(body instanceof ReadableStream) || !path.endsWith("/receive-pack"))
      return body;
    const declared = countOf(headers.get("content-length"));
    if (declared !== undefined) {
      this.ingested.add(declared);
      return body;
    }
    // In 1 MiB slices: the body arrives in pieces of about 4 KiB, and a step per piece is wasted work.
    return counting(sliced(body), (k) => this.ingested.add(k));
  }

  /**
   * The memory restart: held while a job runs, until it ends or reaches its deadline (restartAt),
   * since a stop would end the job. Calls go on meanwhile on this container. A stop for a class
   * outgrown or a push refused isn't held: the job would fail there anyway, and fails fast.
   */
  private restart(c: Container, why: string): void {
    const at = restartAt(this.jobRecords().map(deadlineOf), Date.now());
    if (at === undefined) {
      if (this.restartHeld !== null) clearTimeout(this.restartHeld.timer);
      this.restartHeld = null;
      this.stop(c, why);
      return;
    }
    // At the deadline it stops, whatever runs then: a job started while it was held doesn't put it
    // off again.
    this.restartHeld ??= {
      why,
      timer: setTimeout(() => {
        this.restartHeld = null;
        this.stop(c, why);
      }, at - Date.now()),
    };
  }

  /**
   * Stop the container once no call is using it: now, or when the calls in flight end, at most
   * STOP_WAIT_MS later. Calls that arrive meanwhile wait for the stop and start a new container,
   * so a busy repository can't put it off. Its line says `why`, and how long they waited at most: a start
   * with no such line before it is a Container that slept or ended by itself.
   */
  private stop(c: Container, why: string): void {
    if (this.stopping !== null) return;
    const asked = Date.now();
    let release = (): void => {};
    this.stopping = new Promise<void>((r) => {
      release = r;
    });
    let timer: ReturnType<typeof setTimeout> | null = null;
    let gone = false;
    this.go = (drain) => {
      if (gone) return;
      gone = true;
      if (timer !== null) clearTimeout(timer);
      this.go = null;
      this.quiesce.reset();
      this.starts.forget();
      // This instance's calls have ended, but a deploy's reset may have left the old instance's
      // pushes and clones streaming through this Container: the engine's own count waits for them.
      void (
        drain
          ? drained(() => this.busy(c), BUSY_WAITS_MS)
          : Promise.resolve(false)
      )
        .then(() => c.destroy())
        .catch(() => {})
        .finally(() => {
          this.stopping = null;
          console.info(
            `engine: ${this.ctx.id.name ?? "reader"} stopped for ${why}, ${String(Date.now() - asked)} ms after it was asked to`,
          );
          release();
        });
    };
    if (this.quiesce.want()) this.go(true);
    else timer = setTimeout(() => this.go?.(false), STOP_WAIT_MS);
  }

  private ended(): void {
    if (this.quiesce.end()) this.go?.(true);
  }

  /**
   * How many requests the engine process is serving, by its own count (`/busy`), or undefined where
   * it can't say: not running, or no count in its answer.
   */
  private async busy(c: Container): Promise<number | undefined> {
    if (!c.running) return undefined;
    const res = await c.getTcpPort(PORT).fetch("http://engine/busy", {
      signal: AbortSignal.timeout(BUSY_LIMIT_MS),
    });
    const text = await res.text();
    if (!res.ok || !/^\d+$/.test(text)) return undefined;
    return Number(text);
  }
}

// Rows read and written per invocation, on a counting serve (lib/row-meter.ts).
meterRows(EngineDomain, ["ownUpload", "uploadEnded"]);

/** The refusal of a call the engine never answered, because it stopped with the call in it. */
function engineCut(path: string, e: unknown): HttpError {
  console.warn(failureLine(`engine: ${path} was cut`, e));
  return new HttpError({
    status: 503,
    type: ENGINE_CUT_TYPE,
    message: "The git engine stopped during this call; try again shortly",
    retryAfter: ENGINE_RESTART_RETRY_S,
  });
}

/**
 * A receive's rule for githost's own tokens (ReceiveHead's and ImportRequest's `tokens`): absent is none, so every token
 * refuses; anything but the rule is Repo's bug, refused rather than read as none.
 */
function tokensRuleOf(raw: unknown): TokensRule | undefined {
  if (raw === undefined || raw === null) return undefined;
  const allow: unknown = Reflect.get(Object(raw), "allow");
  const report: unknown = Reflect.get(Object(raw), "report");
  if (
    !Array.isArray(allow) ||
    allow.length > 32 ||
    !allow.every((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h)) ||
    typeof report !== "boolean"
  )
    throw new HttpError({
      status: 400,
      message: "A tokens rule is {allow: hashes (≤ 32), report}",
    });
  return {
    allow: allow.map(String),
    report,
    outside: Reflect.get(Object(raw), "outside") === true,
  };
}
