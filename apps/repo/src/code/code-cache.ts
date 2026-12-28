// The code reads' content-addressed cache:
// the engine's JSON answer to one read, keyed by what makes it what it is, so a repository's hot
// reads stop reaching its engine Container.
//
// - Immutable by construction: the engine's params are oids (refs are resolved before the call),
//   and objects never change. Nothing keeps a value current, so a write-through on a miss is all.
// - The key carries the repository's id, never a name, so another repository (one renamed into
//   this name, a fork) never reads this one's values; and its pack epoch, which a rewrite's swap
//   moves (PacksSql.bumpCacheEpoch): content the rewrite left out is no longer served, from here
//   either. A repack drops no object, so it moves nothing.
// - The gate is the caller's: the Repo DO decides who may read before any call here. A value is
//   never a capability.
// - Only an answer is kept, never a refusal or a failure (an oid missing now may arrive with the
//   next push), and never one past MAX_VALUE: those ask the engine each time.
// - Nor an answer the engine says will be fuller next time (`hlLate`: a diff whose highlighting ran
//   out of its second, crates/engine code.rs DiffHl). Kept, its first reader's plain lines would be
//   everyone's for a day. Its reader is told, and may ask again (`hlWait`).
//   Keeping such a diff for pages that wait for no colors was tried in release 73 and taken out: over an hour, kept
//   answers were given no more often for it, and each was one more write (githost#411).
// - A KV failure is a miss, never the read's failure: the cache only saves the engine its work. So is a get that hasn't
//   answered within LOOKS_MS: comparisons the engine answered in under 0.1 s took 12 to 21 s, with nothing else to
//   wait for (githost#411).
//
// Subrequests: one get; on a miss, the engine's call and one put. A blob's bytes (≤ MAX_VALUE) are
// kept the same way by RepoService, under `blob/`, after the Repo DO's plan has decided the read.
import { failureLine } from "@githost/lib/failure-line";
import { LEFT_OUT } from "@githost/lib/left-out";
import type * as Engine from "../repo/engine-port.ts";

/** What the cache needs of KV: a JSON get and a put with an expiry (a KVNamespace is one). */
interface CodeCacheKv {
  get(key: string, type: "json"): Promise<unknown>;
  put(
    key: string,
    value: string,
    options: { expirationTtl: number },
  ): Promise<void>;
}

/** Where one repository's reads are kept: its id, and its pack epoch now. */
interface CacheScope {
  readonly repoId: number;
  readonly epoch: number;
}

/** How long a read waits for its kept answer before it asks the engine. A get that finds nothing takes well under this. */
const LOOKS_MS = 1_000;
/**
 * How long an object asks the engine without looking first, once a get has taken longer than that. A get can't be
 * called off, and holds one of the object's six places (MOST_KEEPING) until KV answers it: asked on and on, they'd
 * hold them all, and everything else that needs one would wait.
 */
const LOOKS_AGAIN_MS = 10_000;

/** One repository's object and KV: the answers it's keeping now, and when it may look for one again (0: at once). */
interface Keeping {
  now: number;
  looksFrom: number;
}
/**
 * How many answers are kept at once; past it, one is given and not kept. A Durable Object may have six calls to KV
 * (and the like) waiting at a time, for all its requests together, and a put takes about a quarter of a second. With
 * many readers of new pages the puts would hold all six, and every other read would wait behind them.
 */
const MOST_KEEPING = 2;
/** How long one counts among them: a put that hasn't answered by then gives its place back. */
const KEEPS_MS = 10_000;

/**
 * The engine's code answers' version. Bump it with any change to what the engine answers for the
 * same params (a field, a renderer, a highlighter): values under the old one are never read again.
 * The engine's test kept_answers.rs fails when one changed and this didn't. A bump missed for a read it
 * doesn't ask heals in TTL_S, the most a value lives.
 */
const CODE_CACHE_VERSION = 4;
/**
 * The same for rendered Markdown, which has a version of its own: how it's drawn changes more often than anything
 * else here, and raising that one for it made every comparison and commit be worked out again too, all at once.
 */
const RENDERED_VERSION = 6;
const RENDERED: ReadonlySet<string> = new Set(["readme", "markdown"]);

/** The version the engine's answers to `action` are kept under. */
const versionOf = (action: string): number =>
  RENDERED.has(action) ? RENDERED_VERSION : CODE_CACHE_VERSION;

/** A value's life: a day, so a forgotten bump or a stale epoch can't outlive it. */
const TTL_S = 86_400;
/** The largest answer kept (KV allows 25 MiB; the hot reads are far smaller). */
const MAX_VALUE = 1024 * 1024;

const hex = (b: ArrayBuffer): string =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

/** The key of one read: repository, epoch, action, version, and the params' digest. */
async function keyOf(
  scope: CacheScope,
  action: string,
  params: Engine.Params,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(params)),
  );
  return [
    "code",
    String(scope.repoId),
    String(scope.epoch),
    action,
    "v" + String(versionOf(action)),
    hex(digest),
  ].join("/");
}

/** A stored answer: `{a: value}`, so a JSON null the engine answered is a hit, not a miss. */
function storedValue(v: unknown): { readonly hit: unknown } | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) && "a" in v
    ? { hit: v.a }
    : undefined;
}

/**
 * The engine's answer without its `hlLate`, and whether it's one not to keep: it said that, or it's a rendered file
 * that doesn't say what it leaves out. The engine on the last release answers so while a deploy goes up, and kept,
 * it would read as nothing left out (githost#1006).
 */
function settled<T>(value: T): { readonly value: T; readonly late: boolean } {
  if (typeof value !== "object" || value === null)
    return { value, late: false };
  if (!("hlLate" in value))
    return {
      value,
      late:
        "markup" in value &&
        value.markup === "markdown" &&
        "html" in value &&
        typeof value.html === "string" &&
        !value.html.includes(LEFT_OUT),
    };
  const { hlLate, ...rest } = value;
  // What's left is still the answer as its caller types it: the flag is optional in each type that has it.
  return { value: rest as T, late: hlLate === true };
}

/**
 * The engine's answer to `action` with `params`, from the cache when it holds it, else from
 * `ask` (the engine), kept when it's an answer of at most MAX_VALUE. Nobody waits for the keeping:
 * a put takes about a quarter of a second (githost#796). This runs in a Durable Object, which
 * finishes it after the answer has gone.
 */
async function cachedRead<T>(
  kv: CodeCacheKv,
  scope: CacheScope,
  action: string,
  params: Engine.Params,
  keeping: Keeping,
  ask: () => Promise<Engine.Answer<T>>,
): Promise<Engine.Answer<T>> {
  const key = await keyOf(scope, action, params);
  let stored: unknown = null;
  if (Date.now() >= keeping.looksFrom)
    try {
      stored = await within(kv.get(key, "json"), () => {
        keeping.looksFrom = Date.now() + LOOKS_AGAIN_MS;
      });
    } catch (error) {
      console.error(
        failureLine("code cache: get failed, asking the engine", error),
      );
    }
  const held = storedValue(stored);
  // The engine's JSON as it answered it, kept whole: typed as the caller types the engine's
  // (ports.ts engineAnswer), unchecked here.
  if (held !== undefined) return { ok: true, value: held.hit as T };
  const asked = await ask();
  if (!asked.ok) return asked;
  if (!settled(asked.value).late && keeping.now < MOST_KEEPING) {
    keeping.now++;
    let counted = true;
    const done = (): void => {
      if (counted) keeping.now--;
      counted = false;
    };
    const late = setTimeout(done, KEEPS_MS);
    void keep(kv, key, JSON.stringify({ a: asked.value })).finally(() => {
      clearTimeout(late);
      done();
    });
  }
  return asked;
}

/** What `got` answers, or a failure once LOOKS_MS have passed, with `late` called. */
const within = (got: Promise<unknown>, late: () => void): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      late();
      reject(new Error(`no answer within ${String(LOOKS_MS)} ms`));
    }, LOOKS_MS);
    void got.then(resolve, reject).finally(() => {
      clearTimeout(timer);
    });
  });

/** Put `body` under `key`, when it's at most MAX_VALUE. A failure only costs the next read the engine. */
async function keep(kv: CodeCacheKv, key: string, body: string): Promise<void> {
  if (new TextEncoder().encode(body).length > MAX_VALUE) return;
  try {
    await kv.put(key, body, { expirationTtl: TTL_S });
  } catch (error) {
    console.error(failureLine("code cache: put failed", error));
  }
}

// ---- blob bytes (RepoService, after the Repo DO's plan) ----

/** What the blob cache needs of KV: bytes with their headers' facts (a KVNamespace is one). */
interface BlobCacheKv {
  getWithMetadata(
    key: string,
    type: "arrayBuffer",
  ): Promise<{ value: ArrayBuffer | null; metadata: unknown }>;
  put(
    key: string,
    value: ArrayBuffer,
    options: { expirationTtl: number; metadata: BlobFacts },
  ): Promise<void>;
}

/** What a blob's answer says beside its bytes: its status, type and oid. */
interface BlobFacts {
  readonly status: number;
  readonly type: string;
  readonly oid: string;
  /**
   * The blob's whole size, as the engine's `x-githost-size` says it: not the bytes kept, which a
   * `head` read cuts short and base64 lengthens. Null where an entry kept before it is read.
   */
  readonly size: number | null;
}

/** A blob read's key: as a JSON read's, under `blob/`. */
async function blobKeyOf(
  scope: CacheScope,
  params: Engine.Params,
): Promise<string> {
  return "blob" + (await keyOf(scope, "blob", params)).slice("code".length);
}

function factsOf(v: unknown): BlobFacts | undefined {
  return typeof v === "object" &&
    v !== null &&
    "status" in v &&
    typeof v.status === "number" &&
    "type" in v &&
    typeof v.type === "string" &&
    "oid" in v &&
    typeof v.oid === "string"
    ? {
        status: v.status,
        type: v.type,
        oid: v.oid,
        size: "size" in v && typeof v.size === "number" ? v.size : null,
      }
    : undefined;
}

/** A kept blob, or null (a miss, or KV failing: either way the engine is asked). */
async function getBlob(
  kv: BlobCacheKv,
  key: string,
): Promise<{ readonly bytes: ArrayBuffer; readonly facts: BlobFacts } | null> {
  try {
    const { value, metadata } = await kv.getWithMetadata(key, "arrayBuffer");
    const facts = factsOf(metadata);
    return value === null || facts === undefined
      ? null
      : { bytes: value, facts };
  } catch (error) {
    console.error(
      failureLine("blob cache: get failed, asking the engine", error),
    );
    return null;
  }
}

/** Keep a blob's bytes (at most MAX_VALUE); a KV failure only costs the next read the engine. */
async function putBlob(
  kv: BlobCacheKv,
  key: string,
  bytes: ArrayBuffer,
  facts: BlobFacts,
): Promise<void> {
  if (bytes.byteLength > MAX_VALUE) return;
  try {
    await kv.put(key, bytes, { expirationTtl: TTL_S, metadata: facts });
  } catch (error) {
    console.error(failureLine("blob cache: put failed", error));
  }
}

export type { BlobCacheKv, BlobFacts, CacheScope, CodeCacheKv, Keeping };
export {
  KEEPS_MS,
  LOOKS_AGAIN_MS,
  LOOKS_MS,
  MAX_VALUE,
  MOST_KEEPING,
  TTL_S,
  blobKeyOf,
  cachedRead,
  getBlob,
  keyOf,
  putBlob,
  settled,
  versionOf,
};
