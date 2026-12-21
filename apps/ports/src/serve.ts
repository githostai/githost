// One request to an app's address (program#474; auth's port.ts says how a browser gets its pass):
//
// 1. Where the request comes from (admit.ts), before anything else.
// 2. The pass, its cookie. None: a person going to a page is sent to githost, which knows who they are,
//    and comes back with a code (`/.githost/open`); anything else is refused. A pass or a code this isolate
//    doesn't hold is charged to the request's address before auth is asked (`admit`), so made-up ones are
//    turned away here once an address has sent too many, and never reach an Account.
// 3. The grant: asked for at the machine's Account at most once a minute for each pass, by each isolate.
// 4. The machine: the request carried to the app, and its answer back (headers.ts).
//
// Two calls at most, and more only while an answer or a live connection goes on (watch.ts, socket.ts).
import {
  appOrigin,
  appPath,
  formatAppLabel,
  isLocalApps,
  parseAppHost,
  type AppAddress,
} from "@githost/lib/app-address";
import { HttpError } from "@githost/lib/http-error";
import { VERIFY_PERIOD_S } from "@githost/lib/shed";
import { isPage, isVisit, refusal, refuse } from "./admit.ts";
import {
  cookieName,
  formatCookie,
  readCookie,
  toApp,
  toBrowser,
} from "./headers.ts";
import * as Pages from "./pages.ts";

/** A grant as auth gives it, and the machine it's for. */
interface Granted {
  readonly grant: string;
  readonly runnerId: string;
  readonly exp: number;
}

/** What asking again found: they still may, they may not, or it couldn't be asked and is asked again later. */
type Standing = "may" | "may-not" | "unknown";

/** What serving takes of the other Workers, and of the runtime. */
interface PortsDeps {
  readonly apps: string;
  readonly githost: string;
  /** auth: a code used up, for a pass. Throws 404 for one that's no good. */
  readonly takePass: (
    at: AppAddress,
    code: string,
    state: string,
  ) => Promise<{
    readonly pass: string;
    readonly path: string;
    readonly expiresAt: number;
  }>;
  /**
   * Whether auth may be asked about a pass or a code this isolate doesn't hold: charged to the request's
   * address (VerifyLimiter, shed.ts chargeVerify), false once it's over.
   */
  readonly admit: () => Promise<boolean>;
  /** auth: a minute's grant. Throws 404 for a pass that's no good, 409 while the machine isn't up. */
  readonly grant: (at: AppAddress, pass: string) => Promise<Granted>;
  /** The machine's object. */
  readonly machine: (runnerId: string, request: Request) => Promise<Response>;
  /** An answer's body, ended once its person may no longer look (watch.ts). */
  readonly watch: (
    body: ReadableStream<Uint8Array>,
    standing: () => Promise<Standing>,
  ) => ReadableStream<Uint8Array>;
  /** A live connection relayed (socket.ts). */
  readonly relay: (
    res: Response,
    headers: Headers,
    standing: () => Promise<Standing>,
  ) => Response;
}

const OPEN = "/.githost/open";
/** How long a browser has to come back from githost, signing in there included. */
const STATE_S = 3600;
const STATE = /^[0-9a-f]{64}$/;
/** Ask for a new grant this long before the old one ends. */
const SPARE_MS = 5_000;
const MAX_GRANTS = 1000;

const statusOf = (e: unknown): number =>
  e instanceof HttpError ? e.status : 503;

/** Grants in this isolate, by pass. A pass is for one port, so it alone is the key. */
class Grants {
  readonly #kept = new Map<string, Granted>();

  async get(
    deps: PortsDeps,
    at: AppAddress,
    pass: string,
    now: number,
  ): Promise<Granted> {
    const key = formatAppLabel(at) + " " + pass;
    const kept = this.#kept.get(key);
    if (kept !== undefined && kept.exp - SPARE_MS > now) return kept;
    this.#kept.delete(key);
    const granted = await deps.grant(at, pass);
    // Oldest first: a Map keeps the order they came in.
    const oldest = this.#kept.keys().next();
    if (this.#kept.size >= MAX_GRANTS && oldest.done !== true)
      this.#kept.delete(oldest.value);
    this.#kept.set(key, granted);
    return granted;
  }

  /** Whether a grant for `pass` is kept here, and asking for it costs nothing. */
  has(at: AppAddress, pass: string, now: number): boolean {
    const kept = this.#kept.get(formatAppLabel(at) + " " + pass);
    return kept !== undefined && kept.exp - SPARE_MS > now;
  }

  forget(at: AppAddress, pass: string): void {
    this.#kept.delete(formatAppLabel(at) + " " + pass);
  }
}

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return hex(new Uint8Array(digest));
}

const plain = (status: number, text: string): Response =>
  new Response(text + "\n", {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    },
  });

function redirect(to: string, cookies: readonly string[] = []): Response {
  const headers = new Headers({
    location: to,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 303, headers });
}

/**
 * Off to githost to be known there: its page `/-/port`, which sends the browser back with a code. The state
 * stays here in a cookie and only its hash goes, so a code is no use in another browser. One browser keeps
 * one state for an address, so two tabs opened at once both come back.
 */
async function toGithost(
  req: Request,
  deps: PortsDeps,
  at: AppAddress,
  secure: boolean,
  why?: "asleep",
): Promise<Response> {
  const name = cookieName("state", secure);
  const had = readCookie(req, name);
  const state =
    had !== undefined && STATE.test(had)
      ? had
      : hex(crypto.getRandomValues(new Uint8Array(32)));
  const url = new URL(req.url);
  const to = new URL("/-/port", deps.githost);
  to.searchParams.set("at", formatAppLabel(at));
  to.searchParams.set("state", await sha256(state));
  to.searchParams.set("to", appPath(url.pathname + url.search));
  if (why !== undefined) to.searchParams.set("why", why);
  return redirect(to.href, [formatCookie(name, state, STATE_S, secure)]);
}

/** `/.githost/open?code=`: back from githost. The code and this browser's state, for a pass. */
async function open(
  req: Request,
  deps: PortsDeps,
  at: AppAddress,
  secure: boolean,
  grants: Grants,
  now: number,
): Promise<Response> {
  const state = readCookie(req, cookieName("state", secure));
  if (state === undefined) return Pages.cookiesBlocked();
  const code = new URL(req.url).searchParams.get("code") ?? "";
  // Once for the code and the grant after it: a request is charged once.
  if (!(await deps.admit())) return Pages.tooMany();
  try {
    const passed = await deps.takePass(at, code, state);
    // Asked here, where a refusal ends in a page: sent on and refused there, it would go round again.
    await grants.get(deps, at, passed.pass, now).catch((e: unknown) => {
      if (statusOf(e) === 404) throw e;
    });
    const seconds = Math.floor((passed.expiresAt - now) / 1000);
    return redirect(appPath(passed.path), [
      formatCookie(cookieName("pass", secure), passed.pass, seconds, secure),
    ]);
  } catch (e) {
    return statusOf(e) === 404
      ? Pages.cantOpen(deps.githost)
      : Pages.unavailable();
  }
}

/** One request, answered. */
async function serve(
  req: Request,
  deps: PortsDeps,
  grants: Grants,
  now: number,
): Promise<Response> {
  const url = new URL(req.url);
  const at = parseAppHost(url.host, deps.apps);
  if (at === undefined) return plain(404, "Not Found");
  const secure = !isLocalApps(deps.apps);
  const origin = appOrigin(at, deps.apps);
  if (secure && url.protocol === "http:")
    return redirect(origin + url.pathname + url.search);
  const why = refuse(req, origin);
  if (why !== undefined)
    // A browser sent somewhere gets a page; a script, or whoever reads a console, the plain words.
    return why === "from-elsewhere" &&
      req.headers.get("sec-fetch-mode") === "navigate"
      ? Pages.fromElsewhere()
      : refusal(why);
  const page = isPage(req);
  if (url.pathname === OPEN)
    return page
      ? await open(req, deps, at, secure, grants, now)
      : plain(404, "Not Found");

  const pass = readCookie(req, cookieName("pass", secure));
  if (pass === undefined)
    return page
      ? await toGithost(req, deps, at, secure)
      : plain(401, "Open this page in your browser again");
  const failed = async (status: number): Promise<Response> => {
    if (status === 404)
      return page
        ? await toGithost(req, deps, at, secure)
        : plain(401, "Open this page in your browser again");
    if (status === 409)
      return page
        ? await toGithost(req, deps, at, secure, "asleep")
        : plain(503, "The machine is asleep");
    return page
      ? Pages.unavailable()
      : plain(503, "githost couldn't reach the machine");
  };
  if (!grants.has(at, pass, now) && !(await deps.admit()))
    return page ? Pages.tooMany() : tooMany();
  let granted: Granted;
  try {
    granted = await grants.get(deps, at, pass, now);
  } catch (e) {
    return await failed(statusOf(e));
  }

  const headers = toApp(req, origin, at.port);
  headers.set("x-githost-grant", granted.grant);
  if (isVisit(req)) headers.set("x-githost-visit", "1");
  const res = await deps.machine(
    granted.runnerId,
    new Request(origin + "/port" + url.pathname + url.search, {
      method: req.method,
      headers,
      redirect: "manual",
      ...(req.body === null ? {} : { body: req.body, duplex: "half" }),
    }),
  );
  // Asked again while an answer or a live connection goes on.
  const standing = async (): Promise<Standing> => {
    try {
      grants.forget(at, pass);
      await grants.get(deps, at, pass, Date.now());
      return "may";
    } catch (e) {
      return statusOf(e) === 404 ? "may-not" : "unknown";
    }
  };
  if (res.status === 101)
    return deps.relay(res, protocolOf(res.headers), standing);
  switch (res.headers.get("x-githost-app")) {
    case null:
      return new Response(
        res.body === null ? null : deps.watch(res.body, standing),
        {
          status: res.status,
          statusText: res.statusText,
          headers: toBrowser(res.headers, at, deps.apps),
        },
      );
    case "none":
      return page ? Pages.nothingListens(at.port) : nothing();
    case "asleep":
      grants.forget(at, pass);
      return await failed(409);
    // Not for this grant: its machine is another now, or holds someone else's secrets.
    case "refused":
      grants.forget(at, pass);
      return page
        ? Pages.cantOpen(deps.githost)
        : plain(403, "Not yours to open");
    default:
      return await failed(503);
  }
}

/** Nothing listens there, to a page's own request: marked, as the page waiting for the app looks for it. */
function nothing(): Response {
  const res = plain(502, "Nothing is running on this port");
  res.headers.set("x-githost-app", "none");
  return res;
}

/** Over the address's limit, to a page's own request: plain words, and when to try again. */
function tooMany(): Response {
  const res = plain(
    429,
    "Too many tries from your network: try again in a minute",
  );
  res.headers.set("retry-after", String(VERIFY_PERIOD_S));
  return res;
}

function protocolOf(app: Headers): Headers {
  const headers = new Headers();
  const protocol = app.get("sec-websocket-protocol");
  if (protocol !== null) headers.set("sec-websocket-protocol", protocol);
  return headers;
}

export type { Granted, PortsDeps, Standing };
export { Grants, serve };
