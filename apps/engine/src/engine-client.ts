// The engine's typed clients (engine.ts's EngineDomainClient and EngineServiceClient), which repo
// calls: one function per route, each one subrequest, reading the answer into the contract's types.
// EngineDomain is addressed by the grant's repository, read from the seal's payload unverified (it
// only picks the object; the Domain verifies the seal and refuses a grant for another repository).
// A non-2xx answer is thrown as an HttpError (lib's fromHttpErrorResponse), except a push too large
// for the engine's class, which is an answer (ReceiveAnswer's "too-large").

import type {
  DurableObjectStub,
  ReadableStream,
} from "@cloudflare/workers-types";
import { unb64url } from "@githost/lib/bytes";
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";
import { MAX_PACK_HEAD, splitAt } from "./split-stream.ts";
import { ENGINE_CUT_TYPE, LAST_CHOICE, VISITORS_BUSY_TYPE } from "./engine.ts";
import { PARTS_MAX } from "./flight-bounds.ts";
import type {
  CodeRequest,
  EngineReaderClient,
  SearchCodeItem,
  SearchCodeRequest,
  SearchCodeResult,
  CodeResult,
  ConcatRequest,
  TailRequest,
  DeleteRequest,
  DomainAccess,
  EngineDomainClient,
  EngineServiceClient,
  FlightPlan,
  FollowRequest,
  Granted,
  ListPage,
  ListRequest,
  LogBody,
  LogGetRequest,
  LogPutRequest,
  LogParts,
  LogPartsRequest,
  LogRange,
  LogRangeRequest,
  LogsDeleteRequest,
  LogsZipRequest,
  LogsZipResult,
  PutRequest,
  ReceiveHead,
  ServiceAccess,
  UploadPackHead,
  UploadPackResult,
  Forgotten,
  JobAccepted,
  JobRequest,
  TipInfo,
  ProtectCheck,
  TipPaths,
  PathsOutside,
  HookChanges,
  ImportedRef,
  ImportRequest,
  ImportResult,
  LfsTold,
  ListedTwice,
  ReceiveResult,
  OutsideFound,
  TokensFound,
  AdoptRequest,
  AdoptResult,
  FetchedRef,
  FetchProgress,
  FetchResult,
  FetchWhy,
  JobLook,
  JobLookRequest,
} from "./engine.ts";
import { NEEDS_OBJECTS } from "./engine-size.ts";
import { granted } from "./granted.ts";
import { jsonWithin } from "@githost/lib/body-within";

/** How long a concat with a tail has to answer (its headers) before the caller builds instead. */
export const CONCAT_TAIL_ANSWER_MS = 30_000;

/** A code action's JSON answer, at most: past it, the caller's Worker would hold it whole (twice, parsed). */
export const MAX_CODE_JSON_BYTES = 16 * 1024 * 1024;

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === "string");

/** The repository a grant is for, read from its payload, unverified: which EngineDomain to call. */
export function grantRepo(grant: string): string {
  const payload = unb64url(grant.split(".")[1] ?? "");
  let parsed: unknown;
  try {
    parsed =
      payload === undefined
        ? undefined
        : JSON.parse(new TextDecoder().decode(payload));
  } catch {
    parsed = undefined;
  }
  const sub = isRecord(parsed) ? parsed.sub : undefined;
  const repo = isRecord(sub) ? sub.repo : undefined;
  if (typeof repo !== "string" || repo === "")
    throw new HttpError({
      status: 400,
      type: "grant-invalid",
      message: "The grant names no repository",
    });
  return repo;
}

function domain(access: DomainAccess, g: Granted): DurableObjectStub {
  return access.EngineDomain.getByName(grantRepo(g.grant));
}

/** A framed body (engine.ts Framed): the head's length, the head, then `rest` (piped, if a stream). */
function framed(
  head: unknown,
  rest: ReadableStream<Uint8Array> | Uint8Array | null,
): ReadableStream<Uint8Array> {
  const json = new TextEncoder().encode(JSON.stringify(head));
  const first = new Uint8Array(4 + json.byteLength);
  new DataView(first.buffer).setUint32(0, json.byteLength);
  first.set(json, 4);
  const { readable, writable } = new IdentityTransformStream();
  void (async () => {
    const w = writable.getWriter();
    await w.write(first);
    if (rest === null || rest instanceof Uint8Array) {
      if (rest !== null) await w.write(rest);
      w.releaseLock();
      await writable.close();
    } else {
      w.releaseLock();
      await rest.pipeTo(writable);
    }
  })().catch(async (e: unknown) => {
    await writable.abort(e).catch(() => undefined);
  });
  return readable;
}

async function post(
  target: { fetch: DurableObjectStub["fetch"] },
  path: string,
  body: string | ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<Response> {
  return await granted(
    await target.fetch(`https://engine${path}`, {
      ...(signal === undefined ? {} : { signal }),
      method: "POST",
      headers: {
        "content-type":
          typeof body === "string"
            ? "application/json"
            : "application/octet-stream",
      },
      body,
    }),
  );
}

/** The forget keys EngineDomain retired before the call (its x-githost-forgotten). */
function forgottenOf(res: Response): string[] {
  const raw = res.headers.get("x-githost-forgotten");
  if (raw === null) return [];
  const v: unknown = JSON.parse(raw);
  return isStrings(v) ? v : [];
}

const count = (v: unknown): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0;

const isNullableString = (v: unknown): v is string | null =>
  v === null || typeof v === "string";
const optional = <T>(v: unknown, is: (x: unknown) => x is T): T | undefined =>
  v === undefined || v === null ? undefined : is(v) ? v : bad();
const bad = (): never => {
  throw new HttpError({
    status: 502,
    message: "The engine's answer isn't the contract's",
  });
};
const listOf =
  <T>(is: (x: unknown) => x is T) =>
  (v: unknown): v is T[] =>
    Array.isArray(v) && v.every(is);

const isTip = (v: unknown): v is TipInfo =>
  isRecord(v) &&
  typeof v.oid === "string" &&
  typeof v.kind === "string" &&
  isNullableString(v.peeled) &&
  (v.workflows === undefined || typeof v.workflows === "boolean") &&
  (v.subject === undefined || typeof v.subject === "string");
const isCut = (v: unknown): v is { bottom: string[]; heads: string[] } =>
  isRecord(v) && isStrings(v.bottom) && isStrings(v.heads);
const isProtect = (v: unknown): v is ProtectCheck =>
  isRecord(v) &&
  typeof v.ref === "string" &&
  typeof v.forced === "boolean" &&
  (v.merges === null || typeof v.merges === "boolean") &&
  (v.limit === undefined || typeof v.limit === "number");
const isPaths = (v: unknown): v is TipPaths =>
  isRecord(v) &&
  typeof v.ref === "string" &&
  (v.paths === null || isStrings(v.paths));
const isOutside = (v: unknown): v is PathsOutside =>
  isRecord(v) &&
  typeof v.ref === "string" &&
  (v.outside === undefined || isStrings(v.outside)) &&
  (v.count === undefined || typeof v.count === "number") &&
  (v.unknown === undefined || typeof v.unknown === "boolean") &&
  (v.excused === undefined ||
    (isRecord(v.excused) &&
      typeof v.excused.base === "string" &&
      typeof v.excused.path === "string"));
const isHooks = (v: unknown): v is HookChanges =>
  isRecord(v) && (v.refs === undefined || Array.isArray(v.refs));

/**
 * The native engine's receive JSON (main.rs ReceiveRes) as the contract's ReceiveAnswer. Fails
 * closed where it's silent: no `duplicates` is counted as
 * some, so no cut is kept on its word; no `used` is every pack the call listed (`listed`), so the
 * stale check holds the push to all of them rather than to none.
 */
export function received(
  v: unknown,
  forgotten: string[],
  listed: readonly string[],
): { kind: "received" } & ReceiveResult {
  if (
    !isRecord(v) ||
    !isNullableString(v.error ?? null) ||
    !listOf(isTip)(v.tips)
  )
    return bad();
  const error = v.error;
  return {
    kind: "received",
    error: typeof error === "string" ? error : null,
    stored: v.stored === true,
    objects: count(v.objects),
    bytes: count(v.bytes),
    duplicates: v.duplicates === undefined ? 1 : count(v.duplicates),
    tips: v.tips,
    used: optional(v.used, isStrings) ?? [...listed],
    commits: optional(v.commits, isStrings) ?? [],
    carried_by: optional(v.carried_by, isIndexes),
    cut: optional(v.cut, isCut),
    sessions: optional(v.sessions, isStrings),
    sessions_truncated: v.sessions_truncated === true ? true : undefined,
    sessions_ignored:
      typeof v.sessions_ignored === "number" ? v.sessions_ignored : undefined,
    lfs: optional(v.lfs, isLfsTold),
    twice: optional(v.twice, isListedTwice),
    protected: optional(v.protected, listOf(isProtect)),
    paths: optional(v.paths, listOf(isPaths)),
    hooks: optional(v.hooks, isHooks),
    paths_outside: optional(v.paths_outside, listOf(isOutside)),
    tokens: optional(v.tokens, listOf(isTokensFound)),
    tokens_more: v.tokens_more === true ? true : undefined,
    outside_found: optional(v.outside_found, listOf(isOutsideFound)),
    outside_more: v.outside_more === true ? true : undefined,
    forgotten,
    // Every field named: one left out here is dropped for good, and optional, nothing else would say so.
  } satisfies { kind: "received" } & Record<keyof ReceiveResult, unknown>;
}

const isFetchProgress = (v: unknown): v is FetchProgress =>
  isRecord(v) &&
  (v.step === "asking" || v.step === "fetching" || v.step === "checking") &&
  [v.of, v.arrived, v.resolved, v.bytes, v.heard_at].every(
    (n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0,
  );

const isWhy = (v: unknown): v is FetchWhy =>
  typeof v === "string" && Object.hasOwn(WHYS, v);
/** Every reason: a new one is a compile error here. */
const WHYS: Readonly<Record<FetchWhy, true>> = {
  "not-found": true,
  unauthorized: true,
  moved: true,
  "too-large": true,
  "too-many-refs": true,
  "too-long": true,
  stopped: true,
  host: true,
  refused: true,
};

const isFetchedRef = (v: unknown): v is FetchedRef =>
  isRecord(v) &&
  typeof v.ref === "string" &&
  typeof v.oid === "string" &&
  typeof v.kind === "string" &&
  isNullableString(v.peeled) &&
  (v.workflows === undefined || typeof v.workflows === "boolean");

/** A fetch's answer (fetch.rs), read with care: anything else is a throw. */
export function fetched(v: unknown): FetchResult {
  if (!isRecord(v)) return bad();
  const tokens = optional(v.tokens, listOf(isTokensFound)) ?? [];
  if (v.why !== undefined)
    return isWhy(v.why) && typeof v.error === "string"
      ? {
          why: v.why,
          error: v.error,
          refs_count:
            typeof v.refs_count === "number" ? count(v.refs_count) : undefined,
          progress: optional(v.progress, isFetchProgress) ?? null,
          tokens,
          tokens_more: v.tokens_more === true,
        }
      : bad();
  if (
    typeof v.stored !== "boolean" ||
    !listOf(isFetchedRef)(v.refs) ||
    !isNullableString(v.head) ||
    typeof v.listed_at !== "number"
  )
    return bad();
  return {
    stored: v.stored,
    objects: count(v.objects),
    bytes: count(v.bytes),
    duplicates: v.duplicates === undefined ? 1 : count(v.duplicates),
    cut: optional(v.cut, isCut) ?? null,
    lfs: optional(v.lfs, isLfsTold) ?? null,
    refs: v.refs,
    head: v.head,
    listed_at: count(v.listed_at),
    tokens,
    whole: optional(v.whole, isNumbers),
  };
}

const isNumbers = (v: unknown): v is number[] =>
  Array.isArray(v) &&
  v.every((n: unknown) => typeof n === "number" && Number.isSafeInteger(n));

const isLfsTold = (v: unknown): v is LfsTold =>
  isRecord(v) &&
  typeof v.files === "number" &&
  typeof v.bytes === "number" &&
  listOf(isLfsNamed)(v.named) &&
  (v.today === undefined || isLfsToday(v.today));

const isLfsToday = (v: unknown): v is NonNullable<LfsTold["today"]> =>
  isRecord(v) &&
  typeof v.files === "number" &&
  typeof v.bytes === "number" &&
  Array.isArray(v.paths) &&
  v.paths.every((p: unknown) => typeof p === "string");

const isListedTwice = (v: unknown): v is ListedTwice =>
  isRecord(v) &&
  typeof v.folders === "number" &&
  typeof v.folder === "string" &&
  typeof v.name === "string";

const isLfsNamed = (v: unknown): v is readonly [string, number] =>
  Array.isArray(v) &&
  v.length === 2 &&
  typeof v[0] === "string" &&
  typeof v[1] === "number";

/** One githost token found (leaked.rs Found): its holder, its hash and where, never its text. */
const isTokensFound = (v: unknown): v is TokensFound =>
  isPlaced(v) &&
  "account" in v &&
  typeof v.account === "number" &&
  Number.isSafeInteger(v.account) &&
  v.account > 0;

/** Another service's key found (outside.rs Found): its type, its hash and where. */
const isOutsideFound = (v: unknown): v is OutsideFound =>
  isPlaced(v) && "type" in v && typeof v.type === "string";

const isPlaced = (v: unknown): v is Omit<TokensFound, "account"> =>
  isRecord(v) &&
  typeof v.hash === "string" &&
  /^[0-9a-f]{64}$/.test(v.hash) &&
  typeof v.object === "string" &&
  (v.commit === undefined || typeof v.commit === "string") &&
  (v.path === undefined || typeof v.path === "string");

/** carried_by: a list of command indexes, -1 for none. */
const isIndexes = (v: unknown): v is number[] =>
  Array.isArray(v) &&
  v.every(
    (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= -1,
  );

/** One code search hit, as search_query.rs answers it. */
const isSearchItem = (v: unknown): v is SearchCodeItem =>
  isRecord(v) &&
  typeof v.repo === "string" &&
  typeof v.path === "string" &&
  typeof v.sha === "string" &&
  (v.language === null || typeof v.language === "string") &&
  typeof v.score === "number" &&
  Array.isArray(v.matches) &&
  v.matches.every(
    (m: unknown) =>
      isRecord(m) &&
      typeof m.line === "number" &&
      typeof m.text === "string" &&
      Array.isArray(m.ranges) &&
      m.ranges.every(
        (r: unknown) =>
          Array.isArray(r) &&
          r.length === 2 &&
          r.every((n: unknown) => typeof n === "number"),
      ),
  ) &&
  (v.match_lines === undefined || typeof v.match_lines === "number") &&
  (v.content_indexed === undefined || typeof v.content_indexed === "boolean");

const isImportedRef = (v: unknown): v is ImportedRef =>
  isRecord(v) && typeof v.ref === "string" && typeof v.oid === "string";

/** An upload-pack's answer, from EngineDomain or a reader: whole, or its lines and then its pack. */
async function uploadPackAnswer(
  res: Response,
): Promise<UploadPackResult & Forgotten> {
  if (!res.ok) throw await fromHttpErrorResponse(res);
  const forgotten = forgottenOf(res);
  const streamed = res.headers.get("x-githost-pack-stream");
  if (streamed === null)
    return {
      kind: "whole",
      body: await streamOf(res),
      forgotten,
    } satisfies UploadPackResult & Forgotten;
  // The engine names the side-band by its payload size (git's 65515 or 995), not as 0/1/2.
  const max = Number(res.headers.get("x-githost-sideband") ?? 0);
  const band = max === 65515 ? 2 : max === 995 ? 1 : 0;
  const bytes = Number(streamed);
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_PACK_HEAD)
    throw new HttpError({
      status: 502,
      message: "The engine's pack stream names no head",
    });
  const { first, rest } = await splitAt(await streamOf(res), bytes);
  const flight = flightOf(res.headers);
  if (flight !== undefined) {
    // The answer ends after the lines: its pack is the flight's, in R2.
    await rest.cancel();
    return { kind: "flight", lines: first, sideband: band, flight, forgotten };
  }
  return {
    kind: "stream",
    lines: first,
    pack: rest,
    sideband: band,
    forgotten,
  };
}

/**
 * A flight's plan from its answer's headers (`x-githost-flight: <hash>`,
 * `x-githost-flight-plan: <part0>,<size>,<count>`); undefined when the pack follows in the body.
 * A plan the follow couldn't keep to its bounds is the engine's error, said as one.
 */
function flightOf(headers: Headers): FlightPlan | undefined {
  const hash = headers.get("x-githost-flight");
  if (hash === null) return undefined;
  const plan = (headers.get("x-githost-flight-plan") ?? "")
    .split(",")
    .map(Number);
  const [part0, size, count] = plan;
  const part = (n: number | undefined): n is number =>
    n !== undefined && Number.isSafeInteger(n) && n > 0;
  if (
    !/^[0-9a-f]{64}$/.test(hash) ||
    plan.length !== 3 ||
    !part(part0) ||
    !part(size) ||
    count === undefined ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > PARTS_MAX
  )
    throw new HttpError({
      status: 502,
      message: "The engine's flight names no plan this follow can keep to",
    });
  return { hash, part0, size, count };
}

/** A follow's answer: its NDJSON events, or "unknown" when the engine has no such flight. */
async function followAnswer(
  res: Response,
): Promise<ReadableStream<Uint8Array> | "unknown"> {
  if (res.status === 404) {
    await res.body?.cancel();
    return "unknown";
  }
  if (!res.ok) throw await fromHttpErrorResponse(res);
  return await streamOf(res);
}

/** A follow's framed body: the grant's head, then what it asks. */
function followBody(
  head: UploadPackHead,
  req: FollowRequest,
): ReadableStream<Uint8Array> {
  return framed(
    head,
    new TextEncoder().encode(
      JSON.stringify({ hash: req.hash, from: req.from }),
    ),
  );
}

/** The readers' client (engine-reader.ts): each addressed by its name. */
export const engineReader: EngineReaderClient = {
  async uploadPack(access, reader, head, request, lastChoice) {
    const res = await granted(
      await access.EngineReader.getByName(reader).fetch(
        "https://engine/upload-pack",
        {
          method: "POST",
          headers: {
            "content-type": "application/octet-stream",
            ...(lastChoice ? { [LAST_CHOICE]: "1" } : {}),
          },
          body: framed(head, request),
        },
      ),
    );
    return await uploadPackAnswer(res);
  },

  async follow(access, reader, head, req) {
    const res = await granted(
      await access.EngineReader.getByName(reader).fetch(
        "https://engine/flight/follow",
        {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: followBody(head, req),
        },
      ),
    );
    return await followAnswer(res);
  },
};

/** EngineDomain's 503 for a call the engine stopped with, as the error its caller may ask again on. */
function cutCall(message: unknown): HttpError {
  return new HttpError({
    status: 503,
    type: ENGINE_CUT_TYPE,
    message: typeof message === "string" ? message : "The git engine stopped",
  });
}

/** EngineDomain's 503 for a visitor's read there's no place for, as it was thrown there (visitor-line.ts). */
function turnedAway(res: Response, v: Json): HttpError {
  const after = Number(res.headers.get("retry-after") ?? "");
  return new HttpError({
    status: 503,
    type: VISITORS_BUSY_TYPE,
    message:
      typeof v.message === "string" ? v.message : "Try again in a moment.",
    ...(after > 0 ? { retryAfter: after } : {}),
  });
}

/** EngineDomain's client. */
export const engineDomain: Pick<
  EngineDomainClient,
  | "receivePack"
  | "uploadPack"
  | "tail"
  | "follow"
  | "code"
  | "searchCode"
  | "startJob"
  | "lookAtJob"
  | "importPack"
  | "adopt"
  | "logsZip"
> = {
  async receivePack(access, head: ReceiveHead, pack) {
    const res = await post(
      domain(access, head),
      "/receive-pack",
      framed(head, pack),
    );
    const needs = res.headers.get(NEEDS_OBJECTS);
    if (!res.ok && needs !== null) {
      const v: unknown = await res.json();
      return {
        kind: "too-large",
        error:
          isRecord(v) && typeof v.error === "string"
            ? v.error
            : "push too large",
        needsObjects: count(Number(needs)),
      };
    }
    if (!res.ok) throw await fromHttpErrorResponse(res);
    return received(await res.json(), forgottenOf(res), head.scope.keys);
  },

  async uploadPack(access, head: UploadPackHead, request) {
    const res = await post(
      domain(access, head),
      "/upload-pack",
      framed(head, request),
    );
    return await uploadPackAnswer(res);
  },

  async follow(access, head: UploadPackHead, req) {
    return await followAnswer(
      await post(domain(access, head), "/flight/follow", followBody(head, req)),
    );
  },

  async tail(access, req: TailRequest) {
    const res = await post(domain(access, req), "/tail", JSON.stringify(req));
    const body = await streamOf(res);
    const bytes = lengthOf(res, "x-githost-bytes");
    if (bytes === undefined || bytes < 32) {
      await body.cancel().catch(() => undefined);
      throw new HttpError({
        status: 502,
        message: "The engine's tail came with no length",
      });
    }
    return { body, bytes };
  },

  async code(access, req: CodeRequest): Promise<CodeResult> {
    const res = await post(
      domain(access, req),
      `/code/${encodeURIComponent(req.action)}`,
      JSON.stringify(req),
    );
    const type = res.headers.get("content-type") ?? "";
    if (type.startsWith("application/json")) {
      const value = await jsonWithin(res, MAX_CODE_JSON_BYTES);
      // Not an answer of the engine's: it stopped with the call in it.
      if (
        res.status === 503 &&
        isRecord(value) &&
        value.type === ENGINE_CUT_TYPE
      )
        throw cutCall(value.message);
      if (
        res.status === 503 &&
        isRecord(value) &&
        value.type === VISITORS_BUSY_TYPE
      )
        throw turnedAway(res, value);
      return { kind: "json", status: res.status, value };
    }
    if (!res.ok) throw await fromHttpErrorResponse(res);
    const size = res.headers.get("x-githost-size");
    return {
      kind: "stream",
      status: res.status,
      type,
      body: res.body,
      oid: res.headers.get("x-githost-oid") ?? "",
      size: size === null ? null : count(Number(size)),
      ref: null,
    };
  },

  async searchCode(access, req: SearchCodeRequest): Promise<SearchCodeResult> {
    const res = await post(
      domain(access, req),
      "/search/query",
      JSON.stringify(req),
    );
    const v: unknown = await jsonWithin(res, MAX_CODE_JSON_BYTES);
    // The engine's own refusal of a query it can't read (400 or 422, with its `error`): the
    // searcher's to fix. EngineDomain's refusal of the call itself (a grant, a segment not this
    // repository's: `message`) keeps its status; anything else is the engine failing.
    if (res.status === 503 && isRecord(v) && v.type === ENGINE_CUT_TYPE)
      throw cutCall(v.message);
    if (res.status === 503 && isRecord(v) && v.type === VISITORS_BUSY_TYPE)
      throw turnedAway(res, v);
    if (
      (res.status === 400 || res.status === 422) &&
      isRecord(v) &&
      typeof v.error === "string"
    )
      throw new HttpError({
        status: 422,
        type: "validation",
        message: v.error,
      });
    if (res.status >= 400 && res.status < 500)
      throw new HttpError({
        status: res.status,
        message:
          isRecord(v) && typeof v.message === "string"
            ? v.message
            : `The engine refused the search (${String(res.status)})`,
      });
    if (!res.ok)
      throw new HttpError({
        status: 502,
        message: `The engine's search failed (${String(res.status)})`,
      });
    if (
      !isRecord(v) ||
      !Array.isArray(v.items) ||
      !v.items.every(isSearchItem) ||
      typeof v.total_count !== "number"
    )
      return bad();
    return {
      total_count: count(v.total_count),
      incomplete_results: v.incomplete_results === true,
      path_only:
        typeof v.path_only === "number" ? count(v.path_only) : undefined,
      items: v.items,
    };
  },

  async startJob(access, req: JobRequest): Promise<JobAccepted> {
    const res = await post(domain(access, req), "/jobs", JSON.stringify(req));
    if (res.status !== 202) throw await fromHttpErrorResponse(res);
    const v: unknown = await res.json();
    return {
      job_id:
        isRecord(v) && typeof v.job_id === "string" ? v.job_id : req.job_id,
      forgotten: isRecord(v) && isStrings(v.forgotten) ? v.forgotten : [],
    };
  },

  async lookAtJob(access, req: JobLookRequest): Promise<JobLook> {
    const res = await post(
      domain(access, req),
      "/jobs/look",
      JSON.stringify(req),
    );
    if (!res.ok) throw await fromHttpErrorResponse(res);
    const v: unknown = await res.json();
    if (!isRecord(v)) return bad();
    return {
      running: v.running === true,
      progress: optional(v.progress, isFetchProgress) ?? null,
      ended: v.ended === true,
    };
  },

  async importPack(access, req: ImportRequest): Promise<ImportResult> {
    const res = await post(domain(access, req), "/import", JSON.stringify(req));
    if (!res.ok) throw await fromHttpErrorResponse(res);
    const v: unknown = await res.json();
    const { kind: _received, ...r } = received(
      v,
      forgottenOf(res),
      req.scope.keys,
    );
    const refs = isRecord(v)
      ? (optional(v.refs, listOf(isImportedRef)) ?? [])
      : [];
    return { ...r, refs };
  },

  async adopt(access, req: AdoptRequest): Promise<AdoptResult> {
    const res = await post(domain(access, req), "/adopt", JSON.stringify(req));
    if (!res.ok) throw await fromHttpErrorResponse(res);
    const v: unknown = await res.json();
    const n = (x: unknown): number =>
      typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? x : 0;
    if (!isRecord(v) || typeof v.key !== "string")
      throw new HttpError({
        status: 502,
        type: "engine",
        message: "engine: adopt answered no pack",
      });
    return {
      key: v.key,
      objects: n(v.objects),
      bytes: n(v.bytes),
      // Silent, it's counted as some, as `received` does.
      duplicates: v.duplicates === undefined ? 1 : n(v.duplicates),
      commits: isStrings(v.commits) ? v.commits : [],
      fresh: isStrings(v.fresh) ? v.fresh : [],
      held: typeof v.held === "string" ? v.held : null,
      fastForward: v.fastForward === true,
      tooLarge: v.tooLarge === true,
      headMissing: v.headMissing === true,
      lfs: optional(v.lfs, isLfsTold),
      forgotten: forgottenOf(res),
    };
  },

  async logsZip(access, req: LogsZipRequest): Promise<LogsZipResult> {
    const res = await post(
      domain(access, req),
      "/logs/zip",
      JSON.stringify(req),
    );
    if (!res.ok) throw await fromHttpErrorResponse(res);
    const v: unknown = await res.json();
    if (!isRecord(v) || v.key !== req.key)
      throw new HttpError({
        status: 502,
        message: "The engine named no logs ZIP of this attempt",
      });
    return { key: req.key, bytes: count(v.bytes), entries: count(v.entries) };
  },
};

/** EngineService's client: its pack routes (service.ts). */
export const engineService: Pick<
  EngineServiceClient,
  | "concat"
  | "deleteKeys"
  | "list"
  | "put"
  | "putStream"
  | "logPut"
  | "logParts"
  | "logRange"
  | "logGet"
  | "logsDelete"
> = {
  async concat(access, req: ConcatRequest) {
    if (req.tail === undefined)
      return {
        pack: await streamOf(
          await post(
            access.EngineService,
            "/packs/concat",
            JSON.stringify(req),
          ),
        ),
        tailBytes: 0,
      };
    // EngineService answers once the engine has built the tail and begun to send it: seconds at
    // most. Past CONCAT_TAIL_ANSWER_MS without its headers the call is given up (the caller builds
    // the clone instead); once they come, the pack streams with no deadline.
    const abort = new AbortController();
    const timer = setTimeout(() => {
      abort.abort(
        new Error(
          `no answer to a concat with a tail in ${String(CONCAT_TAIL_ANSWER_MS)} ms`,
        ),
      );
    }, CONCAT_TAIL_ANSWER_MS);
    try {
      const res = await post(
        access.EngineService,
        "/packs/concat",
        JSON.stringify(req),
        abort.signal,
      );
      const pack = await streamOf(res);
      const tailBytes = lengthOf(res, "x-githost-tail-bytes");
      if (tailBytes === undefined) {
        await pack.cancel().catch(() => undefined);
        throw new HttpError({
          status: 502,
          message: "EngineService's tailed concat came with no tail length",
        });
      }
      return { pack, tailBytes };
    } finally {
      clearTimeout(timer);
    }
  },
  async deleteKeys(access: ServiceAccess, req: DeleteRequest) {
    const res = await post(
      access.EngineService,
      "/packs/delete",
      JSON.stringify(req),
    );
    if (!res.ok) throw await fromHttpErrorResponse(res);
    const v: unknown = await res.json();
    return { deleted: isRecord(v) ? count(v.deleted) : 0 };
  },
  async list(access: ServiceAccess, req: ListRequest): Promise<ListPage> {
    const res = await post(
      access.EngineService,
      "/packs/list",
      JSON.stringify(req),
    );
    if (!res.ok) throw await fromHttpErrorResponse(res);
    return res.json<ListPage>();
  },
  async put(access: ServiceAccess, req, pack, index) {
    const head: PutRequest = {
      ...req,
      bytes: pack.byteLength,
      ...(index === undefined ? {} : { index: index.byteLength }),
    };
    // The index first (service.ts putRoute), so the pack streams on to R2 after it.
    const both =
      index === undefined
        ? pack
        : new Uint8Array(index.byteLength + pack.byteLength);
    if (index !== undefined) {
      both.set(index, 0);
      both.set(pack, index.byteLength);
    }
    const body = framed(head, both);
    const res = await post(access.EngineService, "/packs/put", body);
    if (!res.ok) throw await fromHttpErrorResponse(res);
    const v: unknown = await res.json();
    return {
      key: isRecord(v) && typeof v.key === "string" ? v.key : req.key,
      bytes: isRecord(v) ? count(v.bytes) : 0,
    };
  },
  async putStream(access: ServiceAccess, req: PutRequest, body) {
    const res = await post(
      access.EngineService,
      "/packs/put",
      framed(req, body),
    );
    if (!res.ok) throw await fromHttpErrorResponse(res);
    const v: unknown = await res.json();
    return {
      key: isRecord(v) && typeof v.key === "string" ? v.key : req.key,
      bytes: isRecord(v) ? count(v.bytes) : 0,
    };
  },
  async logPut(access: ServiceAccess, req: LogPutRequest, log) {
    const res = await post(access.EngineService, "/logs/put", framed(req, log));
    if (!res.ok) throw await fromHttpErrorResponse(res);
    const v: unknown = await res.json();
    return {
      key: isRecord(v) && typeof v.key === "string" ? v.key : req.key,
      bytes: isRecord(v) ? count(v.bytes) : 0,
    };
  },
  async logRange(
    access: ServiceAccess,
    req: LogRangeRequest,
  ): Promise<LogRange> {
    const res = await post(
      access.EngineService,
      "/logs/range",
      JSON.stringify(req),
    );
    if (!res.ok) throw await fromHttpErrorResponse(res);
    const size = Number(res.headers.get("x-githost-log-size"));
    const bytes = new Uint8Array(await res.arrayBuffer());
    // The engine answers at most what was asked; more is a broken answer, never held.
    if (!Number.isSafeInteger(size) || bytes.byteLength > req.length)
      throw new HttpError({
        status: 502,
        message: "The engine's log range isn't one",
      });
    return { bytes, size };
  },
  async logParts(
    access: ServiceAccess,
    req: LogPartsRequest,
  ): Promise<LogParts> {
    const res = await post(
      access.EngineService,
      "/logs/parts",
      JSON.stringify(req),
    );
    if (!res.ok) throw await fromHttpErrorResponse(res);
    const v: unknown = await res.json();
    const texts: unknown = isRecord(v) ? v.texts : undefined;
    if (
      !Array.isArray(texts) ||
      texts.length !== req.keys.length ||
      !texts.every((t) => typeof t === "string")
    )
      throw new HttpError({
        status: 502,
        message: "The engine's log parts aren't an answer",
      });
    return { texts };
  },
  async logGet(access: ServiceAccess, req: LogGetRequest): Promise<LogBody> {
    const res = await post(
      access.EngineService,
      "/logs/get",
      JSON.stringify(req),
    );
    const size = Number(res.headers.get("x-githost-log-size"));
    const body = await streamOf(res);
    if (!Number.isSafeInteger(size) || size < 0) {
      await body.cancel();
      throw new HttpError({
        status: 502,
        message: "The engine's log answered no size",
      });
    }
    return { body, size };
  },
  async logsDelete(access: ServiceAccess, req: LogsDeleteRequest) {
    const res = await post(
      access.EngineService,
      "/logs/delete",
      JSON.stringify(req),
    );
    if (!res.ok) throw await fromHttpErrorResponse(res);
    const v: unknown = await res.json();
    return { deleted: isRecord(v) ? count(v.deleted) : 0 };
  },
};

/** A length header's value: a whole number of bytes, or undefined when absent or not one. */
function lengthOf(res: Response, name: string): number | undefined {
  const raw = res.headers.get(name);
  if (raw === null || !/^\d{1,16}$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

async function streamOf(res: Response): Promise<ReadableStream<Uint8Array>> {
  if (!res.ok) throw await fromHttpErrorResponse(res);
  if (res.body === null)
    throw new HttpError({
      status: 502,
      message: "The engine answered nothing",
    });
  return res.body;
}
