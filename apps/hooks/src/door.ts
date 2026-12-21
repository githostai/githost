// The one way out a hook has (docs/contributing/mods.md, "Calling out"): an object handed to a run by
// RPC, through which it asks for githost's API. The hook sends plain data; the request is built here,
// under the run's seal, and goes to api by service binding. The seal never enters the isolate, and
// nothing answered, thrown or logged carries it.
//
// One door a run, and never the isolate's own network: `globalOutbound` is fixed when an isolate
// loads, and a warm one is used again, so a later run would call as the first. A door is shut when its
// run ends, so one a hook kept calls nothing.
//
// Every refusal is an answer (`{error}`), never a throw: a rejection that crosses the sandbox is
// reported as unhandled even when it's awaited.
import { DOOR_CALLS } from "./contract.ts";
import type { DoorAnswer } from "./types.ts";

/** How long githost gets to answer one. */
const CALL_MS = 10_000;
/** What a hook may send, and be answered, in bytes. */
const ASK_BYTES = 256 * 1024;
export const ANSWER_BYTES = 1024 * 1024;
/** The API, as everyone calls it: nothing else on the instance is a mod's to reach. */
const API = "/api/v3/";

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
/** Passed on from the hook: never a credential, which the door sets itself. */
const ASKED = ["accept", "content-type", "if-none-match", "if-modified-since"];
/** Handed back to it. */
const ANSWERED = [
  "content-type",
  "etag",
  "last-modified",
  "link",
  "location",
  "retry-after",
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
  "x-ratelimit-resource",
  "x-ratelimit-used",
];

export interface DoorAccess {
  /** api's service binding, or a test's stand-in. */
  readonly api: { fetch(req: Request): Promise<Response> };
  /** The instance's public origin, where a hook reads its API's addresses from. */
  readonly origin: string;
  /** The run's seal, for api. */
  readonly seal: string;
}

export interface Door {
  fetch(ask: unknown): Promise<DoorAnswer>;
  /** The run ended: what's under way is given up, and nothing more goes out. */
  shut(): void;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The body, or null when it's over ANSWER_BYTES. */
async function textOf(res: Response): Promise<string | null> {
  if (res.body === null) return "";
  const reader: ReadableStreamDefaultReader<Uint8Array> = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (;;) {
    const read = await reader.read();
    if (read.done) return text + decoder.decode();
    bytes += read.value.byteLength;
    if (bytes > ANSWER_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    text += decoder.decode(read.value, { stream: true });
  }
}

/** The request `ask` is, checked and built afresh, or why it isn't one. */
function requestOf(
  ask: unknown,
  access: DoorAccess,
  signal: AbortSignal,
): Request | string {
  if (!isObject(ask) || typeof ask.url !== "string")
    return "the address is a string";
  const { method, body } = ask;
  if (typeof method !== "string" || !METHODS.includes(method))
    return `the method is one of ${METHODS.join(", ")}`;
  let url: URL;
  try {
    url = new URL(ask.url);
  } catch {
    return "the address is a whole one, as e.repository.url is";
  }
  // Parsed, so any dots are resolved: what's matched is what api routes by.
  if (
    url.origin !== new URL(access.origin).origin ||
    !url.pathname.startsWith(API)
  )
    return `a hook that names "githost" can call only ${new URL(API, access.origin).href}…`;
  url.username = "";
  url.password = "";
  if (body !== undefined && typeof body !== "string")
    return "the body is a string";
  const reads = method === "GET" || method === "HEAD";
  if (reads && body !== undefined) return `a ${method} has no body`;
  if (
    body !== undefined &&
    new TextEncoder().encode(body).byteLength > ASK_BYTES
  )
    return `the body is at most ${String(ASK_BYTES / 1024)} KiB`;
  const headers = new Headers();
  const given = isObject(ask.headers) ? ask.headers : {};
  try {
    for (const [name, value] of Object.entries(given))
      if (ASKED.includes(name.toLowerCase()) && typeof value === "string")
        headers.set(name, value);
  } catch {
    return "a header isn't one HTTP allows";
  }
  headers.set("authorization", `Bearer ${access.seal}`);
  headers.set("user-agent", "githost-mods");
  return new Request(url, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
    // Handed back to the hook, so nothing goes on to a second address.
    redirect: "manual",
    signal,
  });
}

/** A run's door, open until it's shut. */
export function openDoor(access: DoorAccess): Door {
  const over = new AbortController();
  const ended = (): boolean => over.signal.aborted;
  let calls = 0;
  return {
    async fetch(ask) {
      if (ended()) return { error: "this run has ended" };
      if (calls >= DOOR_CALLS)
        return { error: `a run can make ${String(DOOR_CALLS)} calls` };
      const late = AbortSignal.timeout(CALL_MS);
      const req = requestOf(ask, access, AbortSignal.any([over.signal, late]));
      if (typeof req === "string") return { error: req };
      // Only a call that goes out counts: the limit is on Worker invocations, and a refusal here makes none.
      calls++;
      try {
        const res = await access.api.fetch(req);
        const body = await textOf(res);
        if (body === null)
          return {
            error: `the answer is over ${String(ANSWER_BYTES / 1024 / 1024)} MiB: ask for less, as with per_page`,
          };
        const headers: Record<string, string> = {};
        for (const name of ANSWERED) {
          const value = res.headers.get(name);
          if (value !== null) headers[name] = value;
        }
        return { status: res.status, headers, body };
      } catch (error) {
        // Logged for us; the hook hears nothing of what's inside githost.
        const slow = late.aborted;
        if (!ended() && !slow)
          console.error("hooks: a mod's call to api failed:", error);
        return {
          error: ended()
            ? "this run has ended"
            : slow
              ? `githost didn't answer within ${String(CALL_MS / 1000)} s`
              : "githost couldn't be reached",
        };
      }
    },
    shut() {
      over.abort();
    },
  };
}
