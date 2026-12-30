// Asking GitHub for files kept in Git LFS (githost#1193): the batch call, which gives an address for each, and the file
// at one. Everything that keeps a person's token and this githost safe in it is here:
//
// - **The token goes to the batch call on github.com and nowhere else.** That call's address is built from the project's
//   name: a repository's `.lfsconfig` may name another server, and never decides where a token goes.
// - **A file is fetched from one host,** over https, whatever an answer names. One that needs a header sent along isn't
//   fetched: githost sends none there.
// - **No redirect is followed** on either call.
// - **A file's address is a key to it for an hour.** It's used in the step that asked for it, and never stored, logged or
//   put in an error.
//
// https://github.com/git-lfs/git-lfs/blob/main/docs/api/batch.md
import { textWithin, type JsonBody } from "@githost/lib/body-within";
import type { ReadableStream } from "@cloudflare/workers-types";
import type * as GithubRead from "./github-read.ts";

const FILES_HOST = "github-cloud.githubusercontent.com";
const MEDIA = "application/vnd.git-lfs+json";
const WAIT_MS = 30_000;
/** When GitHub says to wait and not how long: its limit for these is a minute's. */
const PAUSE_MS = 60_000;
const MAX_WAIT_MS = 2 * 60 * 60_000;
/** A signed address is about a kilobyte, and at most a hundred are asked for. */
const MAX_ANSWER_BYTES = 1 << 20;
/** The longest a file may take, since the repository's other queued work waits: a megabyte a second, and ten minutes at most. */
const maxMs = (bytes: number): number =>
  Math.min(10 * 60_000, WAIT_MS + bytes / 1000);

/** What of `fetch` is used here, so that a test can stand in for GitHub. */
type GithubLfsSend = (
  url: string,
  init: RequestInit,
) => Promise<
  JsonBody & {
    readonly status: number;
    readonly body: ReadableStream | null;
  }
>;

interface GithubLfsFile {
  readonly oid: string;
  readonly bytes: number;
}

/** What GitHub says of one file: where it is for now, or why there's nothing to fetch. */
type GithubLfsFound =
  | { readonly at: string }
  | { readonly why: "gone" | "refused" | "allowance" };

type GithubLfsBatch =
  | {
      readonly kind: "found";
      readonly files: ReadonlyMap<string, GithubLfsFound>;
    }
  /** Every file of the project alike. `allowance`: GitHub said the owner's is used up. */
  | { readonly kind: "refused"; readonly why: "refused" | "allowance" }
  /** `limited`: too much was asked, which is nobody's failure. */
  | { readonly kind: "wait"; readonly at: number; readonly limited: boolean };

/** One field of a JSON value; undefined where it isn't there. */
const at = (v: unknown, key: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, key) : undefined;

/**
 * GitHub's words for an owner's allowance that's used up, as people have quoted them: "over its data quota", and since
 * 2025 "exceeded its LFS budget". Said any other way it's only a refusal, which is also true.
 */
const isAllowance = (text: string): boolean =>
  /\b(?:data quota|LFS budget)\b/i.test(text);

const isEmpty = (v: unknown): boolean =>
  v === undefined ||
  v === null ||
  (typeof v === "object" && Object.keys(v).length === 0);

function foundOf(object: unknown): GithubLfsFound {
  const error = at(object, "error");
  if (error !== undefined && error !== null) {
    const code = at(error, "code");
    const message = at(error, "message");
    if (code === 404 || code === 410) return { why: "gone" };
    return {
      why:
        typeof message === "string" && isAllowance(message)
          ? "allowance"
          : "refused",
    };
  }
  const download = at(at(object, "actions"), "download");
  const href = at(download, "href");
  if (typeof href !== "string") return { why: "gone" };
  const url = URL.canParse(href) ? new URL(href) : undefined;
  const isOurs =
    url?.protocol === "https:" &&
    url.host === FILES_HOST &&
    url.username === "" &&
    url.password === "";
  return isOurs && isEmpty(at(download, "header"))
    ? { at: url.href }
    : { why: "refused" };
}

/** A header that's a whole number; undefined for any other. */
function numberIn(res: JsonBody, name: string): number | undefined {
  const text = res.headers.get(name) ?? "";
  return /^\d+$/.test(text) ? Number(text) : undefined;
}

/** When to ask again, where GitHub says it was asked too much: in how long, or at what time. Undefined: it doesn't say that. */
function waitOf(
  res: JsonBody & { readonly status: number },
  now: number,
): GithubLfsBatch | undefined {
  const after = numberIn(res, "retry-after");
  const isUsedUp = numberIn(res, "x-ratelimit-remaining") === 0;
  if (
    res.status !== 429 &&
    (res.status !== 403 || (after === undefined && !isUsedUp))
  )
    return undefined;
  const reset = numberIn(res, "x-ratelimit-reset");
  const ms =
    after !== undefined
      ? after * 1000
      : isUsedUp && reset !== undefined
        ? reset * 1000 + 1000 - now
        : PAUSE_MS;
  return {
    kind: "wait",
    at: now + Math.min(MAX_WAIT_MS, Math.max(1000, ms)),
    limited: true,
  };
}

/** Where GitHub has each of `files` for now. One call. */
async function readBatch(
  send: GithubLfsSend,
  { owner, name }: GithubRead.Repository,
  token: string | null,
  files: readonly GithubLfsFile[],
  now: number,
): Promise<GithubLfsBatch> {
  const trouble: GithubLfsBatch = {
    kind: "wait",
    at: now + PAUSE_MS,
    limited: false,
  };
  let status: number;
  let text: string;
  try {
    const res = await send(
      `https://github.com/${owner}/${name}.git/info/lfs/objects/batch`,
      {
        method: "POST",
        body: JSON.stringify({
          operation: "download",
          transfers: ["basic"],
          objects: files.map((f) => ({ oid: f.oid, size: f.bytes })),
        }),
        headers: {
          accept: MEDIA,
          "content-type": MEDIA,
          "user-agent": "githost-import",
          ...(token === null
            ? {}
            : { authorization: `Basic ${btoa(`x-access-token:${token}`)}` }),
        },
        redirect: "manual",
        signal: AbortSignal.timeout(WAIT_MS),
      },
    );
    ({ status } = res);
    const wait = waitOf(res, now);
    if (wait !== undefined) {
      await res.body?.cancel();
      return wait;
    }
    text =
      (await textWithin(res, MAX_ANSWER_BYTES, {
        status: 413,
        type: "too-large",
        message: "GitHub's answer is too large",
      })) ?? "";
  } catch {
    return trouble;
  }
  // Whatever its status: GitHub has used more than one for this.
  if (status !== 200)
    return isAllowance(text)
      ? { kind: "refused", why: "allowance" }
      : status >= 500
        ? trouble
        : { kind: "refused", why: "refused" };
  let said: unknown;
  try {
    said = JSON.parse(text);
  } catch {
    return trouble;
  }
  const objects: unknown = at(said, "objects");
  const answered: readonly unknown[] = Array.isArray(objects) ? objects : [];
  const byOid = new Map(answered.map((o) => [at(o, "oid"), o]));
  return {
    kind: "found",
    files: new Map(
      files.map(({ oid }) => [
        oid,
        byOid.has(oid) ? foundOf(byOid.get(oid)) : { why: "gone" as const },
      ]),
    ),
  };
}

/** The file at `url`, which readBatch just gave, `bytes` long; undefined where it didn't come. One call. */
async function readFile(
  send: GithubLfsSend,
  url: string,
  bytes: number,
): Promise<ReadableStream | undefined> {
  const res = await send(url, {
    headers: { "user-agent": "githost-import" },
    redirect: "manual",
    signal: AbortSignal.timeout(maxMs(bytes)),
  });
  if (res.status === 200 && res.body !== null) return res.body;
  await res.body?.cancel();
  return undefined;
}

export type {
  GithubLfsBatch as Batch,
  GithubLfsFile as File,
  GithubLfsFound as Found,
  GithubLfsSend as Send,
};
export { FILES_HOST, readBatch, readFile };
