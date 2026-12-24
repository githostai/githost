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
import { failureLine } from "@githost/lib/failure-line";
import { DOOR_CALLS, type ModSecret } from "./contract.ts";
import type { DoorAnswer, DoorCall, FetchTarget } from "./types.ts";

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
  /** The secrets it may send, each only to its own origins. Never handed to the hook. */
  readonly secrets: readonly ModSecret[];
  /**
   * A trial (CallRequest.trial). githost is still asked for a write, so that the trial says whether the
   * mod may make it; the repository stops it there (its trial's own checks), whatever this side does.
   */
  readonly trial?: boolean | undefined;
}

/** What a trial says of a call to an outside address, which it never makes. */
const NOT_SENT =
  "not sent: a trial calls no outside address, since nothing could take that back";
const UNANSWERED = "githost hadn't answered when the run ended";
/** The most of what githost said of a write that a trial repeats. */
const SAID_CHARS = 500;

/** What the hook asked to send, as the hook wrote it: a secret is still its placeholder. */
const askedBody = (ask: unknown): string | null =>
  isObject(ask) && typeof ask.body === "string" ? ask.body : null;

/** GitHub's `message` in an error's body, or null. */
function messageIn(body: string): string | null {
  try {
    const v: unknown = JSON.parse(body);
    return isObject(v) && typeof v.message === "string"
      ? v.message.slice(0, SAID_CHARS)
      : null;
  } catch {
    return null;
  }
}

/** How a hook names a secret: `${{ secrets.NAME }}`, put in by the door. */
const PLACEHOLDER = /\$\{\{\s*secrets\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
/** Bodies a secret may go in: ones whose shape is plain to read. */
const SECRET_BODIES = ["application/json", "application/x-www-form-urlencoded"];

/** A secret the run holds: its name, and each form of its value an answer might echo. */
interface Held {
  readonly name: string;
  readonly forms: readonly string[];
}

/** `v`'s UTF-8 bytes in base64, as Basic auth and many echoes carry it. */
function base64(v: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(v)) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** `text` with its placeholders put in, for a request to `origin`, or why not. */
function withSecrets(
  text: string,
  origin: string,
  secrets: readonly ModSecret[],
  sent: Set<string>,
): string | { readonly refused: string } {
  let refused: string | undefined;
  const out = text.replace(PLACEHOLDER, (whole, name: string) => {
    const secret = secrets.find((x) => x.name === name);
    if (secret === undefined) {
      refused ??= `secrets.${name} isn't one this repository's mods may send`;
      return whole;
    }
    if (!secret.origins.includes(origin)) {
      refused ??= `secrets.${name} may go only to ${secret.origins.join(", ")}`;
      return whole;
    }
    sent.add(name);
    return secret.value;
  });
  return refused === undefined ? out : { refused };
}

/** Each secret with the forms of its value an echo might take. */
function heldOf(secrets: readonly ModSecret[]): readonly Held[] {
  return secrets.map(({ name, value: v }) => ({
    name,
    forms: [...new Set([v, encodeURIComponent(v), base64(v)])],
  }));
}

/** `text` with every form of each value held replaced by its placeholder. */
function scrubbed(text: string, held: readonly Held[]): string {
  let out = text;
  for (const { name, forms } of held)
    for (const form of forms)
      if (form !== "") out = out.split(form).join(`\${{ secrets.${name} }}`);
  return out;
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
  /** A trial's calls so far, in order. */
  calls(): readonly DoorCall[];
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
  /** Whether it carries a secret: never to githost, and then its redirects aren't followed. */
  readonly carries: boolean;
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
  // Never in an address, which lands in logs at both ends.
  let decoded: string;
  try {
    decoded = decodeURIComponent(url.href);
  } catch {
    return "the address isn't one: an escape in it is malformed";
  }
  if (
    decoded.match(PLACEHOLDER) !== null ||
    ask.url.match(PLACEHOLDER) !== null
  )
    return "a secret never goes in the address: put it in a header, or a JSON or form body";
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
  // githost's API is never sent a secret: a mod could write it into a comment.
  if (
    to === "githost" &&
    [...Object.values(given), body].some(
      (v) => typeof v === "string" && v.match(PLACEHOLDER) !== null,
    )
  )
    return "a secret never goes to githost's API, where a mod could write it down";
  const secrets = to === "githost" ? [] : access.secrets;
  const sent = new Set<string>();
  try {
    for (const [name, value] of Object.entries(given))
      if (passed.includes(name.toLowerCase()) && typeof value === "string") {
        const put = withSecrets(value, url.origin, secrets, sent);
        if (typeof put !== "string") return put.refused;
        headers.set(name, put);
      }
  } catch {
    return "a header isn't one HTTP allows";
  }
  let sending = body;
  if (body !== undefined && body.match(PLACEHOLDER) !== null) {
    const type =
      (headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ??
      "";
    if (!SECRET_BODIES.includes(type))
      return "a secret goes in a body only with content-type application/json or application/x-www-form-urlencoded";
    const put = withSecrets(body, url.origin, secrets, sent);
    if (typeof put !== "string") return put.refused;
    sending = put;
  }
  if (to === "githost") headers.set("authorization", `Bearer ${access.seal}`);
  headers.set("user-agent", "githost-mods");
  return {
    to,
    carries: sent.size > 0,
    request: new Request(url, {
      method,
      headers,
      ...(sending === undefined ? {} : { body: sending }),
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
  carriesSecret: boolean,
): Promise<Response> {
  let req = first;
  // A request with a secret in it goes to the one address it was checked for, and no further.
  for (let hop = carriesSecret ? HOPS : 0; ; hop++) {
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
  const made: DoorCall[] = [];
  /** A trial's write or outside call: nothing more goes out. */
  let stopped = false;
  // Every answer is scrubbed of every secret the run holds, not only those its request carried:
  // what one call stores at an allowed address, another could read back.
  const held = heldOf(access.secrets);
  return {
    async fetch(ask) {
      if (ended()) return { error: "this run has ended" };
      if (stopped) return { stopped: true };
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
      const { method, url } = built.request;
      const reads = method === "GET" || method === "HEAD";
      const ends = access.trial === true && (built.to === "outside" || !reads);
      // Before anything is awaited, so a second call made beside this one goes nowhere, and one the hook
      // doesn't wait for is told of too.
      stopped = ends;
      const told: DoorCall = {
        method,
        url,
        body: ends ? askedBody(ask) : null,
        to: built.to,
        status: null,
        message: built.to === "outside" ? NOT_SENT : UNANSWERED,
        stopped: ends,
      };
      if (access.trial === true) {
        made.push(told);
        if (built.to === "outside") return { stopped: true };
      }
      try {
        const res =
          built.to === "githost"
            ? await access.api.fetch(built.request)
            : await outsideAnswer(access, built.request, built.carries);
        const body = await textOf(res);
        told.status = res.status;
        told.message =
          res.status < 400 || body === null ? null : messageIn(body);
        if (ends) return { stopped: true };
        if (body === null)
          return {
            error: `the answer is over ${String(ANSWER_BYTES / 1024 / 1024)} MiB: ask for less, as with per_page`,
          };
        // What came back has no secret in it, however the address echoed or kept what it was sent.
        const headers: Record<string, string> = {};
        for (const name of ANSWERED) {
          const value = res.headers.get(name);
          if (value !== null) headers[name] = scrubbed(value, held);
        }
        return {
          status: res.status,
          headers,
          body: scrubbed(body, held),
        };
      } catch (error) {
        // Logged for us; the hook hears nothing of what's inside githost.
        const slow = late.aborted;
        if (ends) return { stopped: true };
        const who = built.to === "githost" ? "githost" : "the address";
        if (!ended() && !slow && built.to === "githost")
          console.error(
            failureLine("hooks: a mod's call to api failed", error),
          );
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
    calls: () => made,
  };
}
