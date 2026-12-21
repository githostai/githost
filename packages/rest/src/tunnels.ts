// The Dev Tunnels management API, as much of it as gh's codespace commands call (program#394): gh reads
// a codespace's `connection.tunnelProperties` (codespaces.ts), then asks the service there for its
// tunnel, and for `ssh`, `cp` and `ports forward` makes sure of its ports:
//   GET    /tunnels/{id}                 the tunnel: its relay endpoint, where gh opens its WebSocket
//   GET    /tunnels/{id}/ports           {value: [...]}: what listens in the machine now
//   GET    /tunnels/{id}/ports/{n}       that port; 404 while nothing listens on it, and gh's own (16634)
//                                        without asking the machine
//   PUT    /tunnels/{id}/ports/{n}       the port, echoed (POST /tunnels/{id}/ports too); 403 for one
//                                        shared with others
//   DELETE /tunnels/{id}/ports/{n}       done
// A tunnel is a codespace, named as it is: an agent's machine (`<owner>-<name>-<id base36>`) or a person's
// own (program#474). The credential is `Authorization: Tunnel <token>`, the codespace's `ports` token, and
// nothing else: the Account that holds the codespace verifies it (tunnel-token.ts) and asks again whether the
// person it names may be in it, on a claim only api can sign. An agent's machine's name says its Account; a
// person's own codespace's is asked of the Account its token names, which refuses one minted anywhere else.
// It's never a principal: nothing here reads or does anything as that person.
//
// githost keeps no ports: a read asks the machine what listens in it. gh's port forwarding runs inside the
// relay's SSH session to githostd's door (tunnel.rs), and gh's create and delete are only it making sure
// the port is listed, so they answer as though it were. Every port is private: only a person who may open
// the machine reaches one, so a create that would let others in (gh's `ports visibility 3000:public`) is
// refused, never echoed as though it had been done.
import * as CodespaceClient from "@githost/auth/codespace-client";
import { codespaceTunnel } from "@githost/auth/session-client";
import { tunnelAccountOf } from "@githost/auth/tunnel-token";
import type { AccountAccess } from "@githost/auth/client";
import type * as Session from "@githost/auth/session";
import type { Reads } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { agentIdOf, codespaceName } from "./codespaces.ts";
import { tunnelClusterOf } from "./connection.ts";
import { isOwnName } from "./own-codespaces.ts";
import { namesOf, notFound } from "./names.ts";

/** Each call's subrequests at most: the agent's Account (1), its name (1). */
export const BOUNDS = { tunnelCall: 2 } as const;

/** What a tunnel call needs: the agent's Account on api's `tunnel` claim, the directory, the origin. */
export interface TunnelDeps {
  readonly auth: AccountAccess;
  readonly directory: Reads;
  readonly origin: string;
}

/** The path gh's relay socket opens on, by the agent's name. */
const RELAY_PATH = "/-/machine/tunnel";

/**
 * gh's own port in a codespace, its gRPC, which githostd's tunnel serves on the channel itself (tunnel.rs's
 * GRPC_PORT): nothing listens on it in the machine, so it's answered here, never asked of the machine, and
 * `ssh` and `cp` don't wait on what the machine says is listening.
 */
const OWN_PORT = 16634;

/** Longest port body read: a port's settings are a few fields. */
const MAX_PORT_BODY = 16 * 1024;

/** One answer: its status and JSON body. */
export interface TunnelAnswer {
  readonly status: number;
  readonly body: unknown;
}

const unauthorized = (): HttpError =>
  new HttpError({
    status: 401,
    type: "unauthorized",
    message:
      "A tunnel's calls take its codespace's token: Authorization: Tunnel <token>",
  });

const notAllowed = (): HttpError =>
  new HttpError({ status: 405, type: "method", message: "Method Not Allowed" });

/** The token of `Authorization: Tunnel <token>`; undefined for any other. */
export function tunnelTokenOf(
  authorization: string | null,
): string | undefined {
  const m = /^Tunnel\s+(\S+)$/i.exec(authorization ?? "");
  return m?.[1];
}

/** A port number, 1–65535, or undefined. */
function portOf(raw: string): number | undefined {
  if (!/^\d{1,5}$/.test(raw)) return undefined;
  const n = Number(raw);
  return n >= 1 && n <= 65535 ? n : undefined;
}

/**
 * One call under `/tunnels/`: `segments` the path after it, `body` a PUT's or POST's JSON (undefined
 * otherwise). 401 without a Tunnel token; 404 for a tunnel that isn't a codespace, a token that isn't
 * this codespace's `ports` token, or a person who may no longer open its machine (the Account's
 * answer, alike for each). Calls: the Account (1), which asks the machine for its ports where they're read;
 * an agent's name for its relay (1, only for an agent's tunnel itself).
 */
export async function tunnelCall(
  deps: TunnelDeps,
  method: string,
  segments: readonly string[],
  authorization: string | null,
  body: unknown,
): Promise<TunnelAnswer> {
  const [id = "", sub, port, ...more] = segments;
  if (more.length > 0 || (sub !== undefined && sub !== "ports"))
    throw notFound();
  const portNumber = port === undefined ? undefined : portOf(port);
  if (port !== undefined && portNumber === undefined) throw notFound();
  const allowed =
    sub === undefined
      ? method === "GET"
      : port === undefined
        ? method === "GET" || method === "POST"
        : method === "GET" || method === "PUT" || method === "DELETE";
  if (!allowed) throw notAllowed();
  const token = tunnelTokenOf(authorization);
  if (token === undefined) throw unauthorized();
  const name = id.toLowerCase();
  const asksPorts =
    sub === "ports" && method === "GET" && portNumber !== OWN_PORT;
  const opened = isOwnName(name)
    ? await personsTunnel(deps, name, token, asksPorts)
    : await agentsTunnel(deps, name, token, asksPorts, sub === undefined);
  const { clusterId, domain } = tunnelClusterOf(deps.origin);
  const own = { tunnelId: name, clusterId };
  if (sub === undefined) {
    const relay = new URL(RELAY_PATH, deps.origin);
    relay.protocol = relay.protocol === "http:" ? "ws:" : "wss:";
    relay.searchParams.set(...opened.relay);
    return {
      status: 200,
      body: {
        ...own,
        domain,
        name,
        endpoints: [
          {
            hostId: String(opened.hostId),
            connectionMode: "TunnelRelay",
            clientRelayUri: relay.href,
          },
        ],
        ports: [],
      },
    };
  }
  if (method === "GET" && portNumber === OWN_PORT)
    return { status: 200, body: ownPort(own) };
  if (method === "GET") {
    const listed = (opened.ports ?? []).map((p) => listedPort(p, own));
    if (portNumber === undefined)
      return { status: 200, body: { value: listed } };
    const one = listed.find((p) => p.portNumber === portNumber);
    if (one === undefined)
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: `Nothing is listening on port ${String(portNumber)}`,
      });
    return { status: 200, body: one };
  }
  if (method === "DELETE") return { status: 200, body: {} };
  return { status: 200, body: portBody(body, portNumber, own) };
}

/** A tunnel, as its Account let it be opened: its host, the relay's query naming it, and its ports where asked. */
interface Opened {
  readonly hostId: number;
  /** Read only for the tunnel itself. */
  readonly relay: readonly [string, string];
  readonly ports: readonly Session.OpenPort[] | null;
}

/**
 * An agent's machine's tunnel, at the agent's Account, whose id its name ends with (1); and for the tunnel
 * itself (`forRelay`), the agent's name (1), whose words must be the name's, or it's no tunnel of this name.
 */
async function agentsTunnel(
  deps: TunnelDeps,
  name: string,
  token: string,
  asksPorts: boolean,
  forRelay: boolean,
): Promise<Opened> {
  const agentId = agentIdOf(name);
  if (agentId === undefined) throw notFound();
  const opened = await codespaceTunnel(
    deps.auth,
    { accountId: agentId },
    token,
    asksPorts,
  );
  if (!forRelay)
    return { hostId: agentId, relay: ["agent", ""], ports: opened.ports };
  const agent = (await namesOf(deps, [], [agentId])).accounts.get(agentId);
  const [owner = "", agentName = ""] = (agent?.login ?? "").split("/");
  if (
    agent === undefined ||
    codespaceName({ id: agentId, owner, name: agentName }) !== name
  )
    throw notFound();
  return {
    hostId: agentId,
    relay: ["agent", agent.login],
    ports: opened.ports,
  };
}

/**
 * A person's own codespace's tunnel (program#474). Its name doesn't say whose it is, so it's asked of the
 * Account its token names (1), which verifies the token, that it's for this codespace, and that its person
 * may still be in it, before anything is done; a token naming anyone else is only asked of the wrong Account.
 */
async function personsTunnel(
  deps: TunnelDeps,
  name: string,
  token: string,
  asksPorts: boolean,
): Promise<Opened> {
  const person = tunnelAccountOf(token);
  if (person === undefined) throw notFound();
  const opened = await CodespaceClient.tunnel(
    deps.auth,
    { accountId: person },
    name,
    token,
    asksPorts,
  );
  return { hostId: person, relay: ["codespace", name], ports: opened.ports };
}

/** A listening port as Dev Tunnels says one. gh reads `accessControl` without checking it's there. */
interface ListedPort {
  readonly tunnelId: string;
  readonly clusterId: string;
  readonly portNumber: number;
  readonly protocol: "auto";
  /** gh leaves out the ones labeled `InternalPort`, and shows these. */
  readonly labels: readonly ["UserForwardedPort"];
  /** The program's name; empty where the machine can't say. */
  readonly description: string;
  /** No entry lets anyone else in, which gh reads as `private`. */
  readonly accessControl: { readonly entries: readonly [] };
}

function listedPort(
  { port, program }: Session.OpenPort,
  own: { readonly tunnelId: string; readonly clusterId: string },
): ListedPort {
  return {
    ...own,
    portNumber: port,
    protocol: "auto",
    labels: ["UserForwardedPort"],
    description: program ?? "",
    accessControl: { entries: [] },
  };
}

/** gh's own port, labeled so that gh keeps it out of what it shows. */
function ownPort(own: {
  readonly tunnelId: string;
  readonly clusterId: string;
}): Record<string, unknown> {
  return {
    ...own,
    portNumber: OWN_PORT,
    protocol: "auto",
    labels: ["InternalPort"],
    description: "",
    accessControl: { entries: [] },
  };
}

/** Whether a port's body asks that others be let in: an access entry that isn't a denial. */
function letsOthersIn(accessControl: unknown): boolean {
  const entries: unknown =
    typeof accessControl === "object" && accessControl !== null
      ? Reflect.get(accessControl, "entries")
      : undefined;
  return (
    Array.isArray(entries) &&
    entries.some(
      (e: unknown) =>
        typeof e !== "object" ||
        e === null ||
        Reflect.get(e, "isDeny") !== true,
    )
  );
}

/** A port as gh sent it, its number and tunnel set: what a create answers. */
function portBody(
  body: unknown,
  portNumber: number | undefined,
  own: { readonly tunnelId: string; readonly clusterId: string },
): Record<string, unknown> {
  const sent: Record<string, unknown> =
    typeof body === "object" && body !== null && !Array.isArray(body)
      ? { ...(body as Record<string, unknown>) }
      : {};
  if (letsOthersIn(sent["accessControl"]))
    throw new HttpError({
      status: 403,
      type: "port-private-only",
      message:
        "A codespace's ports are private here: only someone who may open the codespace can reach one",
    });
  const asked = sent["portNumber"];
  const n =
    portNumber ??
    (typeof asked === "number" && Number.isInteger(asked)
      ? portOf(String(asked))
      : undefined);
  if (n === undefined)
    throw new HttpError({
      status: 400,
      type: "validation",
      message: "portNumber: 1 to 65535",
    });
  return { ...sent, portNumber: n, ...own };
}

export { MAX_PORT_BODY };
