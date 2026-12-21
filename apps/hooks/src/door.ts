// The one way out a hook has (docs/contributing/mods.md, "Calling out"): an object handed to a run by
// RPC, through which it asks for githost's API or a public https address, as its matcher's `fetch`
// says. The hook sends plain data; the request is built here. githost's API is called under the run's
// seal, by service binding, and the seal never enters the isolate, and nothing answered, thrown or
// logged carries it. Anywhere else is called by this Worker's own fetch, with nothing of githost's.
//
// One door a run, and never the isolate's own network: `globalOutbound` is fixed when an isolate
// loads, and a warm one is used again, so a later run would call as the first. A door is shut when its
// run ends, so one a hook kept calls nothing.
//
// Every refusal is an answer (`{error}`), never a throw: a rejection that crosses the sandbox is
// reported as unhandled even when it's awaited.
import { DOOR_CALLS } from "./contract.ts";
import type { DoorAnswer, FetchTarget } from "./types.ts";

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
/** Passed on to an outside address too: there the hook brings its own credential, if any. */
const ASKED_OUTSIDE = [...ASKED, "authorization"];
/** Redirects followed to the same origin; one to another is handed back to the hook. */
const HOPS = 3;
/** Names that are never public, wherever this runs: the edge blocks more once they resolve. */
const LOCAL_NAMES =
  /(^|\.)(localhost|local|internal|arpa|home|lan|corp|intranet)$/;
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
  /** This Worker's own fetch, for a public https address. */
  readonly outside: { fetch(req: Request): Promise<Response> };
  /** The instance's public origin, where a hook reads its API's addresses from. */
  readonly origin: string;
  /** The run's seal, for api. */
  readonly seal: string;
  /** Where the hook's matcher lets it call. */
  readonly to: readonly FetchTarget[];
}

/** Why `url` isn't a public https address a hook may call, or null when it is. */
export function outsideProblem(url: URL, origin: string): string | null {
  if (url.protocol !== "https:") return "an outside address is https";
  // The URL parser gives a default port as "".
  if (url.port !== "") return "an outside address is on https's own port";
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  // Parsed, so 0x7f.1 and the like are dotted already, and IPv6 is bracketed.
  if (host.startsWith("[") || /^[0-9.]+$/.test(host))
    return "an outside address is a name, not an IP address";
  if (!host.includes(".") || LOCAL_NAMES.test(host))
    return "an outside address is a public name";
  const own = new URL(origin).hostname.toLowerCase();
  if (host === own || host.endsWith("." + own))
    return `githost's own addresses are called as "githost", by its API`;
  return null;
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

/** Where a call goes, and what it sends there. */
interface Built {
  readonly to: "githost" | "outside";
  readonly request: Request;
}

/** The request `ask` is, checked and built afresh, or why it isn't one. */
function requestOf(
  ask: unknown,
  access: DoorAccess,
  signal: AbortSignal,
): Built | string {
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
  const githost = new URL(access.origin).origin;
  // Parsed, so any dots are resolved: what's matched is what api routes by.
  const to = url.origin === githost ? "githost" : "outside";
  if (to === "githost") {
    if (!access.to.includes("githost"))
      return `this hook calls githost's API only if its matcher says so: { fetch: ["githost"] }`;
    if (!url.pathname.startsWith(API))
      return `a hook that names "githost" can call only ${new URL(API, access.origin).href}…`;
  } else {
    if (!access.to.includes("https"))
      return access.to.includes("githost")
        ? `a hook that names "githost" can call only ${new URL(API, access.origin).href}…`
        : 'this hook calls outside addresses only if its matcher says so: { fetch: ["https"] }';
    const problem = outsideProblem(url, access.origin);
    if (problem !== null) return problem;
  }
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
  const passed = to === "githost" ? ASKED : ASKED_OUTSIDE;
  try {
    for (const [name, value] of Object.entries(given))
      if (passed.includes(name.toLowerCase()) && typeof value === "string")
        headers.set(name, value);
  } catch {
    return "a header isn't one HTTP allows";
  }
  if (to === "githost") headers.set("authorization", `Bearer ${access.seal}`);
  headers.set("user-agent", "githost-mods");
  return {
    to,
    request: new Request(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
      // Handed back to the hook, or followed here to the same origin: never on to a second address.
      redirect: "manual",
      signal,
    }),
  };
}

/**
 * An outside address's answer, with redirects to the same origin followed (at most HOPS). One to
 * another origin, or past HOPS, is the answer: the hook decides whether to go there.
 */
async function outsideAnswer(
  access: DoorAccess,
  first: Request,
): Promise<Response> {
  let req = first;
  for (let hop = 0; ; hop++) {
    const res = await access.outside.fetch(req.clone());
    const location = res.headers.get("location");
    if (![301, 302, 303, 307, 308].includes(res.status) || location === null)
      return res;
    const next = URL.parse(location, req.url);
    if (
      hop >= HOPS ||
      next === null ||
      next.origin !== new URL(req.url).origin ||
      outsideProblem(next, access.origin) !== null
    )
      return res;
    await res.body?.cancel();
    // As browsers do: a 303, or a 301 or 302 after anything but a read, goes on as a GET.
    const asGet =
      res.status === 303 ||
      ((res.status === 301 || res.status === 302) &&
        req.method !== "GET" &&
        req.method !== "HEAD");
    req = new Request(next, {
      method: asGet ? "GET" : req.method,
      headers: req.headers,
      ...(asGet || req.body === null
        ? {}
        : { body: await req.clone().arrayBuffer() }),
      redirect: "manual",
      signal: req.signal,
    });
  }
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
      const built = requestOf(
        ask,
        access,
        AbortSignal.any([over.signal, late]),
      );
      if (typeof built === "string") return { error: built };
      // Only a call that goes out counts: the limit is on Worker invocations, and a refusal here makes none.
      calls++;
      try {
        const res =
          built.to === "githost"
            ? await access.api.fetch(built.request)
            : await outsideAnswer(access, built.request);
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
        const who = built.to === "githost" ? "githost" : "the address";
        if (!ended() && !slow && built.to === "githost")
          console.error("hooks: a mod's call to api failed:", error);
        return {
          error: ended()
            ? "this run has ended"
            : slow
              ? `${who} didn't answer within ${String(CALL_MS / 1000)} s`
              : `${who} couldn't be reached`,
        };
      }
    },
    shut() {
      over.abort();
    },
  };
}
