// A person in an agent's machine (program#394, journey 1), from the browser: the machine page's island
// calls `/-/machine/<op>?agent=<owner/name>&…` (pages/-/machine/[op].ts), and this carries the call to the
// agent's Account, which decides who may (whoever may steer it, a person only, and only the login's person
// where it runs on a Claude login) and hands it on through its runner's queue to githostd's door in the
// container. A shell is one WebSocket held through the chain.
//
// What the door answers (crates/githostd/src/machine_door.rs), with paths relative to the agent's folder:
// - `shell?terminal&cols&rows`: a WebSocket on one of the viewer's terminals there, which goes on without it.
//   Binary frames are what to draw and what's typed, and text frames are the two ends' own talk
//   (machine_door.rs says each).
// - `ls?path`: `{entries:[{name,type,size,mtime,branch?}], truncated}`; no path is the folder itself, and is
//   recorded as arriving.
// - `file?path&offset&length`: bytes, at most 1 MiB; a negative offset counts from the end (a log's tail).
//   `x-size` and `x-mtime` say the whole file's. `take=1` records it as taken out.
//   The whole file's answer has its `ETag`, its sha-256 as base64 in quotes.
// - `tar?path`: a folder as .tar.gz, recorded as taken out.
// - `lately?within`: what changed within that many seconds, newest first.
// - `changes`: what the agent changed in each clone there since it left the default branch, and its commits.
// - `diff?path&file`: one changed file of the clone at `path`, `{diff, truncated}`.
// - `ports`: what listens in the machine, githost's own left out: `{ports:[{port,program,since}]}`. The page is
//   answered `MachinePorts` (portsCall): each with its address where this githost serves apps, and the
//   machine's name for `gh codespace ports forward`.
//   The whole file's answer has its `ETag`, its sha-256 as base64 in quotes.
// - `watch`: a WebSocket that tells a page when what it has open changes (crates/githostd/src/watch.rs).
// - `follow?session`: a WebSocket that tells a page what the agent does as it does it (crates/githostd/src/follow.rs).
// - `view?view&port&path&width&height&scale&dark`: a WebSocket that shows an app running there as pictures, and takes what
//   the viewer does on them (crates/githostd/src/app_view.rs). `view` is the page's own name for it,
//   to join it again by, and `asked=1` says they pressed for it. In a codespace of
//   the viewer's own only.
// - `names?ignored`: every file's path, sorted: `{files:[path], truncated}`. For a list that was `truncated`, the
//   header `x-githost-find` gives letters, and only the paths that hold them in order come back. It has an
//   `ETag`: asked again with `If-None-Match`, a list that hasn't changed is a 304. A page may ask it by itself,
//   each time after the last has answered: it's no visit.
// - `search?case&word&regex&include&ignored&page`: what's in the files, as NDJSON, a file a line as it's
//   found: `{path, lines:[{line, text, at, hits:[[start,end]]}], more}`, then `{done, files, lines, stopped}`.
//   Empty lines between mean only that it's still looking. `hits` are offsets in `text`, which starts at `at` in its
//   line. What to search for is the header `x-githost-find`, `encodeURIComponent` of it, never the address,
//   which logs keep. The next search with the same `page`, an id the page makes up, ends this one.
// - PUT `file?path`: the body written there; `If-None-Match: *` answers 412 when it exists. Recorded as put in.
//   `If-Match: <ETag>` saves it only while the file is still as it was opened: 200 with its new `ETag`, else 412
//   with the file's bytes now and their `ETag` (past 1 MiB, JSON and the `ETag`), or 410 when it's gone.
// - PUT `file?path&act`, no body: `folder` makes it, `move` renames `from` to it (412 `exists` when something's
//   there), and `remove` deletes it, folders whole, by the same `If-Match` where it's given (412 `changed`).
// - `draft`: words typed and not saved, the viewer's own, each `tab`'s apart (a name the page makes up). PUT
//   `draft?path&tab` with `{etag, base?, text}` keeps them, `base` being the text they started from: sent the first
//   time, and again on a 409 `base`. 413 `too-many` or `too-large`. `draft` lists `{drafts:[{path,tab,etag,at}]}`,
//   `draft?path&tab` answers one, both texts as they were sent, and PUT with `act=remove` lets it go. A PUT of `file`
//   with that `tab` does too, once it's kept. `draft?path&saved=1`: the viewer's last save, `{etag, over, text, at}`.
//   Not on the agent's stream. It counts as being there, being all that says somebody is typing, unless `auto=1`
//   says it was sent only because somebody else's change came in.
// - PUT `commit?path=<clone>` with `{files?, message?, branch?, push?}`: commits those files and no others, as the
//   viewer, on a new `branch` when it's given, and pushes. Answers a JSON object a line: `{said}` as git and its hooks
//   print, then `{done:{commit,pushed,why}}`, `why` as crates/githostd/src/commit.rs has it. The commit stays when
//   the push fails. In an agent's machine nothing is pushed (`agents-machine`): it would go out as the agent.
// - PUT `clear?retired=<owner/name>&looked=<ms>`, in the viewer's own codespace: deletes the folder that retired agent
//   left there, as it was when githost-runner looked at it (`looked`, its report's). `{bytes}` freed. Nothing goes on
//   409 `changed` (something in it has changed since: ask again with what's there now) or `busy` (its agent is still
//   at work there), or 404 `no-folder`. On a person's own computer it's 404: they delete those themselves.
// - `auto=1` on `file` or `ls`: the page asks by itself, on news, so nobody counts as being there.
// Each answer carries `x-limited-at` (ms) where the account's month of machine time has a limit that is
// reached, or will be this month as it's going: the machine stops ten minutes after. One from a computer of the
// viewer's own names it: `x-computer-id`, and `x-computer-name` percent-encoded.
//
// Refusals come as JSON `{message, type}`: 403 `machine-login-person-only` (it runs on someone's Claude
// login), 403 `over-limit` (the month's machine time is used up), 409 `not-running` (asleep: no machine to open yet), 409 `starting` (starting or held: it opens once it runs; `codespace` says which of the person's codespaces holds it, and why), 409 `in-codespace` (it works in a codespace of the viewer's own, which `codespace` names), 404 (no such agent, or not yours to open).
//
// Bounds, in subrequests: 2 (the directory's login, then the agent's Account), plus the middleware's.
import * as CodespaceClient from "@githost/auth/codespace-client";
import { HttpError } from "@githost/lib/http-error";
import * as SessionClient from "@githost/auth/session-client";
import { tunnelAccountOf } from "@githost/auth/tunnel-token";
import { isOwnName } from "@githost/rest/own-codespaces";
import type { Services } from "./services/request";
import { agentNamed } from "./account/sessions";
import type {
  MachinePort,
  MachineMemory,
  MachinePorts,
  StoppedApp,
  StoppedCommand,
} from "./machine-view";
import { appOrigin, appsApart } from "@githost/lib/app-address";
import type { DirectoryAgent } from "@githost/directory/read";
import { codespaceName } from "@githost/rest/codespaces";
import { withoutAuthor } from "./machine-author";

/** The ops the door serves, and the method each takes. */
const OPS: Readonly<Record<string, readonly string[]>> = {
  shell: ["GET"],
  ls: ["GET"],
  file: ["GET", "PUT"],
  tar: ["GET"],
  lately: ["GET"],
  changes: ["GET"],
  diff: ["GET"],
  ports: ["GET"],
  watch: ["GET"],
  follow: ["GET"],
  view: ["GET"],
  draft: ["GET", "PUT"],
  names: ["GET"],
  search: ["GET"],
  unpushed: ["GET"],
  commit: ["PUT"],
  clear: ["PUT"],
};

/** Whether `op` is one of the door's, called with a method it takes. */
export function isMachineCall(op: string, method: string): boolean {
  return OPS[op]?.includes(method) === true;
}

/**
 * Whether the call came from githost's own page. A WebSocket's handshake carries cookies but no CORS, so a
 * page elsewhere could otherwise open a shell as the viewer; a PUT could put a file in. `Sec-Fetch-Site`
 * where the browser sends it, else `Origin`, which every WebSocket handshake and every PUT carries.
 */
export function sameOrigin(request: Request, origin: string): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null) return site === "same-origin";
  const from = request.headers.get("origin");
  if (from !== null) return from === origin;
  return request.method === "GET" && request.headers.get("upgrade") === null;
}

/** Wake the agent `login`'s machine for a visit, the agent left asleep: auth's `POST /machine/wake`. */
export async function wakeMachine(s: Services, login: string): Promise<void> {
  const agent = await agentNamed(s, login);
  await s.withSeal(async (on) => {
    s.budget.spend("auth machine wake");
    const env = await s.env();
    await SessionClient.wakeMachine(
      { AccountDomain: env.AccountDomain, token: on ?? undefined },
      { accountId: agent.id },
    );
  });
}

/**
 * Start the viewer's own codespace `name`, opened while it's stopped or failed: auth's `POST /codespaces/start`.
 * `evenIfLocked`: they pressed Start where the page says it's locked.
 */
export async function startCodespace(
  s: Services,
  name: string,
  evenIfLocked: boolean,
): Promise<void> {
  const person = s.viewerId;
  if (person === null)
    throw new HttpError({ status: 401, message: "Sign in first" });
  const [acted] = await s.withSeal(async (on) => {
    s.budget.spend("auth codespaces act");
    const env = await s.env();
    return await CodespaceClient.act(
      { AccountDomain: env.AccountDomain, token: on ?? undefined },
      { accountId: person },
      "start",
      [name],
      evenIfLocked,
    );
  });
  // Started, or asked to be; else why not, as the page says it (lib/machine-view.ts refusalOf).
  if (acted === undefined || acted.done) return;
  if (acted.why === "access-ended")
    throw new HttpError({
      status: 403,
      type: "access-ended",
      message:
        "Your access to this codespace's repository has ended, so it can't be started",
    });
  if (acted.why === "locked")
    throw new HttpError({
      status: 409,
      type: "locked",
      message: "This codespace stays stopped until you start it from its page",
    });
  throw new HttpError({ status: 404, message: "Not found" });
}

/**
 * Carry one call to the agent `login`'s Account, its answer as it comes. `session`: this browser's own, which a
 * WebSocket it opens ends with.
 */
export async function machineCall(
  s: Services,
  login: string,
  op: string,
  request: Request,
  session: string | null,
): Promise<Response> {
  return await carry(s, await agentNamed(s, login), op, request, session);
}

/** The door's `ports`, each with its address where there is one, and the machine's name for `gh`. */
export async function portsCall(
  s: Services,
  login: string,
  request: Request,
): Promise<Response> {
  const agent = await agentNamed(s, login);
  const env = await s.env();
  const apps = appsApart(env.APPS_DOMAIN, env.PUBLIC_ORIGIN);
  return await withAddresses(
    await carry(s, agent, "ports", request, null),
    codespaceName(agent),
    (port) =>
      apps === "" ? null : appOrigin({ agentId: agent.id, port }, apps),
  );
}

/** The viewer's own codespace's `ports`, in the same shape: each at the codespace's own name (lib's app-address.ts). */
export async function codespacePortsCall(
  s: Services,
  name: string,
  request: Request,
): Promise<Response> {
  const env = await s.env();
  const apps = appsApart(env.APPS_DOMAIN, env.PUBLIC_ORIGIN);
  return await withAddresses(
    await codespaceCall(s, name, "ports", request, null),
    name,
    (port) => (apps === "" ? null : appOrigin({ codespace: name, port }, apps)),
  );
}

/** The door's answer as `MachinePorts`, or a refusal as it came. */
async function withAddresses(
  res: Response,
  codespace: string,
  address: (port: number) => string | null,
): Promise<Response> {
  if (!res.ok) return res;
  const door = (await res.json()) as {
    readonly ports: readonly (Omit<MachinePort, "address" | "agent"> & {
      readonly agent?: string | null;
    })[];
    // A githostd from before it said so (a codespace not started since the deploy, a computer not updated).
    readonly stopped?: readonly StoppedApp[];
    readonly commands?: readonly StoppedCommand[];
    /** `command` is null where the conversation doesn't name what's going. */
    readonly running?: readonly {
      readonly agent: string;
      readonly command: string | null;
      readonly since: number;
    }[];
    readonly computer?: string;
    readonly memory?: MachineMemory;
  };
  const answer: MachinePorts = {
    ports: door.ports.map((p) => ({
      port: p.port,
      program: p.program,
      since: p.since,
      agent: p.agent ?? null,
      address: address(p.port),
    })),
    stopped: door.stopped ?? [],
    commands: door.commands ?? [],
    running: door.running ?? [],
    codespace,
    computer: door.computer ?? null,
    memory: door.memory ?? null,
  };
  return Response.json(answer);
}

async function carry(
  s: Services,
  agent: DirectoryAgent,
  op: string,
  request: Request,
  session: string | null,
): Promise<Response> {
  return await s.withSeal(async (on) => {
    if (on === null)
      return new Response(JSON.stringify({ message: "Sign in first" }), {
        status: 401,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    s.budget.spend("auth machine");
    const env = await s.env();
    return await SessionClient.machine(
      { AccountDomain: env.AccountDomain, token: on },
      { accountId: agent.id },
      op,
      withoutAuthor(request),
      session,
    );
  });
}

/**
 * Carry one call to the viewer's own codespace `name`, its answer as it comes. auth answers 404 to anyone but its
 * person, whoever else asks, admins and the organization's owners included (codespace-open-ops.ts). `session` as
 * machineCall's.
 */
export async function codespaceCall(
  s: Services,
  name: string,
  op: string,
  request: Request,
  session: string | null,
): Promise<Response> {
  const person = s.viewerId;
  return await s.withSeal(async (on) => {
    if (on === null || person === null)
      return new Response(JSON.stringify({ message: "Sign in first" }), {
        status: 401,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    s.budget.spend("auth codespace machine");
    const env = await s.env();
    return await CodespaceClient.machine(
      { AccountDomain: env.AccountDomain, token: on },
      { accountId: person },
      name,
      op,
      withoutAuthor(request),
      session,
    );
  });
}

/** What became of deleting a retired agent's folder: the bytes freed, or githost-runner's word for why it stayed. */
export type ClearedFolder =
  | { readonly bytes: number }
  | {
      readonly kept: "changed" | "busy" | "no-folder" | "failed";
    };

/**
 * Delete the folder the retired `agent` left in the viewer's own codespace, as they saw it when it was looked at at
 * `looked` (ms); anything changed since and it stays (githost#778). Bounds: 1.
 */
export async function clearFolder(
  s: Services,
  codespace: string,
  agent: string,
  looked: number,
): Promise<ClearedFolder> {
  const asked = new URL("https://machine/clear");
  asked.search = new URLSearchParams({
    retired: agent,
    looked: String(looked),
  }).toString();
  const res = await codespaceCall(
    s,
    codespace,
    "clear",
    new Request(asked, { method: "PUT" }),
    null,
  );
  const said: unknown = await res.json().catch(() => null);
  const of = (key: string): unknown =>
    typeof said === "object" && said !== null
      ? Reflect.get(said, key)
      : undefined;
  if (res.ok) {
    const bytes = of("bytes");
    return { bytes: typeof bytes === "number" ? bytes : 0 };
  }
  const type = of("type");
  return {
    kept:
      type === "changed" || type === "busy" || type === "no-folder"
        ? type
        : "failed",
  };
}

/**
 * `gh codespace ssh`'s tunnel into the agent `login`'s codespace (program#394), or a person's own codespace
 * when `login` is its name (ownTunnelCall): the Dev Tunnels relay
 * WebSocket gh dials, carried to the agent's Account on web's claim for no one, with the `connect` tunnel
 * token gh presented (`Authorization: Tunnel …`) as its only credential; the Account checks it, and the
 * person it names. No session and no cookie count here: whoever holds the token is whom it was minted for.
 */
export async function tunnelCall(
  s: Services,
  login: string,
  tunnel: string,
): Promise<Response> {
  if (isOwnName(login)) return await ownTunnelCall(s, login, tunnel);
  const agent = await agentNamed(s, login);
  s.budget.spend("auth codespace relay");
  const env = await s.env();
  return await SessionClient.codespaceRelay(
    {
      AccountDomain: env.AccountDomain,
      token: await s.claimOn("auth", "tunnel", null),
    },
    { accountId: agent.id },
    tunnel,
  );
}

/**
 * The same into a person's own codespace `name` (program#474). Its name doesn't say whose it is, so it's
 * carried to the Account the token names, which verifies it, that it's for this codespace, and that its
 * person may still be in it, before anything opens; a token naming anyone else reaches only the wrong Account.
 */
async function ownTunnelCall(
  s: Services,
  name: string,
  tunnel: string,
): Promise<Response> {
  const person = tunnelAccountOf(tunnel);
  if (person === undefined) return new Response(null, { status: 404 });
  s.budget.spend("auth codespace relay");
  const env = await s.env();
  return await CodespaceClient.relay(
    {
      AccountDomain: env.AccountDomain,
      token: await s.claimOn("auth", "tunnel", null),
    },
    { accountId: person },
    name,
    tunnel,
  );
}
