// A person's way into an agent's machine (program#394, journey 1): ContainerDomain hands a sealed call on
// to githostd's machine door inside the container (crates/githostd/src/machine_door.rs), on DOOR_PORT.
// Who may reach it is decided before here, by repo (its runner-queue's machine route); this only carries
// the call through, adds the door's key, and counts a visit as work so the container isn't stopped as
// idle while someone is in it.
//
// The door's guard: a key fresh at each start of the container (GITHOSTD_DOOR_KEY, which githostd doesn't
// pass on to sessions), sent as `x-githost-door`, and any request with an `Origin` refused. The agent's
// own browser could otherwise be steered by a page to a WebSocket on 127.0.0.1, which CORS doesn't block;
// a page can't set a header on one.
//
// A shell is one WebSocket held from the browser to the door: a fixed number of calls, whatever is typed.
// It joins a terminal that githostd keeps (terminals.rs), so its end isn't the terminal's, and a page left
// open with nobody using it is nobody in the machine: only what's typed or printed counts.

import { failureLine } from "@githost/lib/failure-line";
import * as AgentGithost from "./agent-githost.ts";
import type { Used } from "./codespace-awake.ts";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";

/** The door's port in the container (machine_door.rs). */
const DOOR_PORT = 7703;
/** The header carrying the door's key. */
const DOOR_HEADER = "x-githost-door";
/** Who a machine call is by: the person auth let in, carried by repo beside its seal for the agent. */
const BY_HEADER = "x-githost-by";
/** The time zone their terminals keep time by, in a codespace of theirs; absent: not known. */
const ZONE_HEADER = "x-githost-zone";

/**
 * Whether a call sealed for `acting`, asked by `by` (BY_HEADER), is for whose container this is: an agent's by
 * the seal alone, since repo decided who may; a person's own codespace only when the seal acts for them and
 * they're who asked. Nobody named is nobody.
 */
const isFor = (
  of: AgentGithost.MachineOf,
  acting: number,
  by: string | null,
): boolean =>
  acting === AgentGithost.accountOf(of) &&
  ("agentId" in of || by === String(of.ownerId));

/**
 * Whether a call `by` (BY_HEADER's value) may open a machine whose start opened `holds`'s own codespace
 * secrets (container-domain.ts SECRETS_OF): anyone when it holds none, else that person alone. Anything
 * unreadable either side refuses.
 */
function mayOpenHolding(holds: unknown, by: string | null): boolean {
  if (holds === undefined) return true;
  if (typeof holds !== "number" || by === null || !/^[1-9]\d*$/.test(by))
    return false;
  return Number(by) === holds;
}

/**
 * Who has been inside a machine since it started: a person's id, or "several". Undefined, never kept: nobody. One
 * value however many there are, since it only answers whether anybody but one person has.
 */
type Inside = number | "several";

/** `inside` once whoever `by` names (BY_HEADER's value) is in too. */
function entered(inside: unknown, by: string | null): Inside {
  if (by === null || !/^[1-9]\d*$/.test(by)) return "several";
  const who = Number(by);
  return inside === undefined || inside === who ? who : "several";
}

/**
 * Whether `person`'s own secrets may come into a machine that's up, holding `holds`'s (as mayOpenHolding has it):
 * it holds nobody else's, and nobody else has been `inside`, where what they left running could read them.
 */
const mayBring = (holds: unknown, inside: unknown, person: number): boolean =>
  (holds === undefined || holds === person) &&
  (inside === undefined || inside === person);
/** A visit with nothing done for this long is over (the design's "10 minutes with nothing done"). */
const VISIT_IDLE_MS = 10 * 60_000;

/** What a machine call may ask of the door: its own paths, no others. */
const OPS = new Set([
  "shell",
  "tunnel",
  "ls",
  "file",
  "tar",
  "lately",
  "changes",
  "diff",
  "names",
  "search",
  "ports",
  "watch",
  "follow",
  "view",
  "draft",
  "commit",
  "unpushed",
  "clear",
  "health",
]);
type MachineOp =
  | "shell"
  | "tunnel"
  | "ls"
  | "file"
  | "tar"
  | "lately"
  | "changes"
  | "diff"
  | "names"
  | "search"
  | "ports"
  | "watch"
  | "follow"
  | "view"
  | "draft"
  | "commit"
  | "unpushed"
  | "clear"
  | "health";

/**
 * What a page left open asks by itself (what changed lately, to hear of
 * the month's limit; the agent's changes; what's listening; the files' names), and its terminal joined
 * again when a connection drops, and hearing when what it has open changes or what an agent is doing:
 * that's nobody in it.
 */
const ASKED_BY_THE_PAGE: ReadonlySet<MachineOp> = new Set([
  "lately",
  "changes",
  "ports",
  "names",
  "shell",
  "watch",
  "follow",
]);

/** The ops that answer with a WebSocket. */
const SOCKETS: ReadonlySet<MachineOp> = new Set([
  "shell",
  "tunnel",
  "watch",
  "follow",
  "view",
]);

const isMachineOp = (v: string): v is MachineOp => OPS.has(v);

/** The method each op takes: `file` and `draft` both read and write. */
function allowed(op: MachineOp, method: string): boolean {
  if (op === "commit" || op === "clear") return method === "PUT";
  if (op === "file" || op === "draft")
    return method === "GET" || method === "PUT";
  return method === "GET";
}

/** A fresh door key: 256 bits, hex. */
function newDoorKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Relays a shell's socket from the door (machine-shell.ts, which only a Worker compiles): the answer to give
 * the caller, `touch` on whatever is typed or printed (the binary frames: a text frame is only the page's
 * and the door's own talk, terminals.rs) and `ended` once when either end closes.
 */
type ShellPipe = (
  door: unknown,
  on: { readonly touch: () => void; readonly ended: () => void },
  headers?: Headers,
) => Response;

/** What a relay uses of the container's port: workers-types' `Fetcher` from `getTcpPort`. */
interface DoorPort {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

/**
 * The door asked, where a container that runs may still have nothing listening on it: githostd not up yet, or
 * gone. The runtime throws then, and a throw would leave this object as a bare 500 nobody logs (githost#683), so
 * it's said here, and answered as a 503 `door-unanswered`.
 */
async function askDoor(
  port: DoorPort,
  url: string,
  init: RequestInit,
  what: string,
): Promise<Response> {
  try {
    return await port.fetch(url, init);
  } catch (error) {
    // A port's own refusal, as a computer's says it's offline (repo's computer-door.ts), is its to say.
    if (error instanceof HttpError) throw error;
    console.error(
      failureLine(`machine-door: the door didn't answer ${what}`, error),
    );
    throw new HttpError({
      status: 503,
      type: "door-unanswered",
      message: "The machine's door didn't answer: try again in a moment",
    });
  }
}

/** The query a machine call may pass to the door: only these names, each once. */
const PASSED = [
  "path",
  "file",
  "offset",
  "length",
  "within",
  "terminal",
  "as",
  "cols",
  "rows",
  "auto",
  // Whose work `follow` tells of: the session's id (crates/githostd/src/follow.rs).
  "session",
  // How `names` and `search` look (crates/githostd/src/find.rs); what for is a header (relay).
  "case",
  "word",
  "regex",
  "include",
  "ignored",
  "page",
  "act",
  "from",
  "tab",
  "saved",
  "author_name",
  "author_email",
  "asked",
  // Which app `view` shows, how large and how sharp, and the page's name for the view (crates/githostd/src/app_view.rs).
  "view",
  "port",
  "width",
  "height",
  "scale",
  "dark",
  // Whose folder `clear` deletes, and when the page's word on it was from.
  "retired",
  "looked",
  // Whether `diff` leaves out what the clone's commits already have (crates/githostd/src/changes.rs).
  "loose",
];

function doorUrl(op: MachineOp, search: URLSearchParams): string {
  const out = new URLSearchParams();
  for (const name of PASSED) {
    const value = search.get(name);
    if (value !== null) out.set(name, value.slice(0, 4096));
  }
  const q = out.toString();
  return "http://door/" + op + (q === "" ? "" : "?" + q);
}

/** The visits under way in this object: open SSH connections, and when anything was last done. */
class Visits {
  #tunnels = 0;
  #lastAt = 0;

  touch(now: number): void {
    this.#lastAt = now;
  }

  opened(now: number): void {
    this.#tunnels += 1;
    this.#lastAt = now;
  }

  closed(now: number): void {
    this.#tunnels = Math.max(0, this.#tunnels - 1);
    this.#lastAt = now;
  }

  /** Whether someone is in the machine: an SSH connection open, or something done lately. */
  under(now: number): boolean {
    return this.#tunnels > 0 || now - this.#lastAt < VISIT_IDLE_MS;
  }
}

/**
 * A commit's answer, the machine in use until its end: a hook can run a whole test suite and print nothing. A page
 * that goes away doesn't stop git, so the rest is read all the same.
 */
function inUseUntilRead(
  body: ReadableStream<Uint8Array>,
  visits: Visits,
  now: () => number,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let open = true;
  visits.opened(now());
  const ended = (): void => {
    if (open) visits.closed(now());
    open = false;
  };
  return new ReadableStream<Uint8Array>({
    async pull(page) {
      try {
        const { done, value } = await reader.read();
        if (!done) {
          page.enqueue(value);
          return;
        }
        ended();
        page.close();
      } catch (error) {
        ended();
        throw error;
      }
    },
    async cancel() {
      try {
        while (!(await reader.read()).done);
      } finally {
        ended();
      }
    },
  });
}

/**
 * Carry one call to the door. A shell is relayed by `pipe` through a pair this object holds, so the visit's
 * end is seen; everything else is passed through as it comes, body streamed both ways.
 */
async function relay(
  port: DoorPort,
  key: string,
  op: MachineOp,
  request: Request,
  visits: Visits,
  now: () => number,
  pipe: ShellPipe,
): Promise<Response> {
  const search = new URL(request.url).searchParams;
  const url = doorUrl(op, search);
  const headers = new Headers({ [DOOR_HEADER]: key });
  // A read a page makes again because a file it has open changed, and unsaved words sent only because somebody else's
  // change came into them, say so with `auto=1`. Nothing searches by itself, whatever it says.
  const byItself =
    ASKED_BY_THE_PAGE.has(op) ||
    // Opened by a press the first time, and by the page after a lost connection.
    (op === "view" && search.get("asked") !== "1") ||
    (op !== "search" &&
      (request.method === "GET" || op === "draft") &&
      search.get("auto") === "1");
  if (!byItself) visits.touch(now());
  // Whose terminals, unsaved words and saves: githostd shows a person only their own.
  const by = request.headers.get(BY_HEADER);
  if (by !== null) headers.set(BY_HEADER, by);
  const zone = request.headers.get(ZONE_HEADER);
  if (zone !== null) headers.set(ZONE_HEADER, zone);
  if (SOCKETS.has(op)) {
    headers.set("Upgrade", "websocket");
    const res = await askDoor(port, url, { headers }, op);
    const door: unknown = Reflect.get(res, "webSocket");
    if (res.status !== 101 || door === null || door === undefined) {
      return new Response(await res.text(), {
        status: res.status === 101 ? 502 : res.status,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    if (op === "tunnel") visits.opened(now());
    return pipe(door, {
      // An app's pictures are nobody doing anything: one with a clock in it would keep the machine up for as long as
      // a tab was open. What a person does in it, githostd counts (`used`).
      touch: () => {
        if (op !== "view") visits.touch(now());
      },
      ended: () => {
        if (op === "tunnel") visits.closed(now());
      },
    });
  }
  // `content-digest` both ways: the door keeps nothing damaged on its way in, and the page checks
  // what it reads. `x-githost-find` is what to find: never in the address, which logs keep.
  for (const name of [
    "content-type",
    "content-length",
    "content-digest",
    "if-none-match",
    "if-match",
    "x-githost-find",
  ]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const res = await askDoor(
    port,
    url,
    {
      method: request.method,
      headers,
      ...(request.method === "PUT" ? { body: request.body } : {}),
    },
    op,
  );
  // Only what the page needs of the door's answer: never anything it sets for itself.
  const out = new Headers();
  for (const name of [
    "content-type",
    "content-length",
    "content-digest",
    "etag",
    "x-size",
    "x-mtime",
    "x-truncated",
  ]) {
    const value = res.headers.get(name);
    if (value !== null) out.set(name, value);
  }
  const body =
    op === "commit" && res.body !== null
      ? inUseUntilRead(res.body, visits, now)
      : res.body;
  return new Response(body, { status: res.status, headers: out });
}

/** Where the ports Worker asks for an app: `/port` and then the path and query the browser asked for. */
const APP = "/port/";
/** Its grant (lib's port-grant.ts), and whether a person opened the page, which counts as a visit. */
const GRANT_HEADER = "x-githost-grant";
const VISIT_HEADER = "x-githost-visit";
/** The door's names for what it's asked (app_port.rs). */
const APP_PORT_HEADER = "x-githost-port";
const APP_TARGET_HEADER = "x-githost-target";
const APP_ORIGIN_HEADER = "x-githost-app-origin";

/** On an answer that isn't the app's: why (app_port.rs says `none` and `closed`). */
const SAYS_HEADER = "x-githost-app";

/** A refusal of this object's, told apart from anything the app answers. */
function appRefusal(error: unknown): Response {
  const res = toHttpErrorResponse(error);
  const headers = new Headers(res.headers);
  headers.set(
    SAYS_HEADER,
    res.status === 409 ? "asleep" : res.status === 403 ? "refused" : "failed",
  );
  return new Response(res.body, { status: res.status, headers });
}

/** The path and query of the app that a `/port/…` address asks for. */
function appTarget(url: URL): string {
  return url.pathname.slice(APP.length - 1) + url.search;
}

/**
 * Carry a browser's request to what listens on `port` in the container, as it came: the door hands it to
 * the app, and the app's whole answer goes back. Whoever is looking was let in by a grant before here. A
 * page's own requests and its live connection are nobody doing anything, so only a page somebody opened
 * counts as a visit; otherwise a tab left open would keep the machine up for good.
 */
async function relayApp(
  door: DoorPort,
  key: string,
  port: number,
  request: Request,
  visits: Visits,
  now: () => number,
  pipe: ShellPipe,
): Promise<Response> {
  const headers = new Headers();
  for (const [name, value] of request.headers)
    if (!name.startsWith("x-githost-") && name !== "origin")
      headers.append(name, value);
  const origin = request.headers.get("origin");
  // The door refuses any `Origin`, so the app's own goes under another name and is put back there.
  if (origin !== null) headers.set(APP_ORIGIN_HEADER, origin);
  headers.set(DOOR_HEADER, key);
  headers.set(APP_PORT_HEADER, String(port));
  headers.set(APP_TARGET_HEADER, appTarget(new URL(request.url)));
  if (request.headers.has(VISIT_HEADER)) {
    headers.set(VISIT_HEADER, "1");
    visits.touch(now());
  }
  const res = await askDoor(
    door,
    "http://door/port",
    {
      method: request.method,
      headers,
      redirect: "manual",
      ...(request.body === null ? {} : { body: request.body }),
    },
    "port",
  );
  if (res.status !== 101) return res;
  // The subprotocol the app chose: a browser that offered some drops a connection that names none.
  const chosen = new Headers();
  const protocol = res.headers.get("sec-websocket-protocol");
  if (protocol !== null) chosen.set("sec-websocket-protocol", protocol);
  return pipe(
    Reflect.get(res, "webSocket"),
    { touch: () => {}, ended: () => {} },
    chosen,
  );
}

/** The door of a running machine, and its key. */
interface Door {
  readonly port: DoorPort;
  readonly key: string;
}

/** How long githostd has to come to rest: it waits up to a minute for the jobs under way itself. */
const REST_MS = 2 * 60_000;

const ask = (door: Door, path: string): Promise<Response> =>
  door.port.fetch("http://door/machine/" + path, {
    method: "POST",
    headers: { [DOOR_HEADER]: door.key },
    signal: AbortSignal.timeout(REST_MS),
  });

/**
 * Have a codespace's githostd come to rest before its disk is saved: it takes no more jobs, puts its agents
 * to sleep and writes everything out. "busy" when it said it can't yet, and it has gone on working then.
 * "unanswered" when it isn't there to ask: the disk is saved as it is.
 */
async function rest(door: Door): Promise<"rested" | "busy" | "unanswered"> {
  try {
    const answer = await ask(door, "rest");
    await answer.body?.cancel();
    if (answer.ok) return "rested";
    return answer.status === 503 ? "busy" : "unanswered";
  } catch (error) {
    console.error(failureLine("machine door: rest", error));
    return "unanswered";
  }
}

/** How long githostd has to say when it was last used: it only reads two clocks. */
const USED_MS = 10_000;

/** When a codespace was last used, by this clock; undefined when githostd can't be asked. Asking isn't use. */
async function used(door: Door, now: () => number): Promise<Used | undefined> {
  try {
    const answer = await door.port.fetch("http://door/used", {
      headers: { [DOOR_HEADER]: door.key },
      signal: AbortSignal.timeout(USED_MS),
    });
    if (!answer.ok) {
      await answer.body?.cancel();
      return undefined;
    }
    const said: unknown = await answer.json();
    const act: unknown = Reflect.get(Object(said), "acted_secs");
    const sign: unknown = Reflect.get(Object(said), "stirred_secs");
    if (typeof act !== "number" || typeof sign !== "number") return undefined;
    return { actAt: now() - act * 1000, signAt: now() - sign * 1000 };
  } catch (error) {
    console.error(failureLine("machine door: used", error));
    return undefined;
  }
}

/** It isn't stopping after all: githostd takes jobs again. Asked twice, the second changes nothing. */
async function rise(door: Door): Promise<void> {
  try {
    const answer = await ask(door, "rise");
    await answer.body?.cancel();
  } catch (error) {
    console.error(failureLine("machine door: rise", error));
  }
}

export {
  type Door,
  rest,
  rise,
  used,
  APP,
  appRefusal,
  appTarget,
  GRANT_HEADER,
  relayApp,
  VISIT_HEADER,
  BY_HEADER,
  isFor,
  mayOpenHolding,
  type Inside,
  entered,
  mayBring,
  DOOR_HEADER,
  DOOR_PORT,
  VISIT_IDLE_MS,
  Visits,
  allowed,
  doorUrl,
  isMachineOp,
  newDoorKey,
  relay,
  type DoorPort,
  type MachineOp,
  type ShellPipe,
};
