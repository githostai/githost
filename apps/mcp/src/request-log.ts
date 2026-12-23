// The request's log line: who made it (never a credential), what it asked and how it was answered.
// One per request, so an hour's requests can be summed by caller or by owner (auth's shared bucket
// for an owner's agents is sized from them). The path goes without its query. A tool that refuses answers 200
// with the error inside, so the line names the tool and the refusal's type: never what it was asked or said.
import type { Principal } from "@githost/lib/claims";

/** Who made a request, once the transport knew, and the JSON-RPC method it called. */
interface Noted {
  readonly principal: Principal | undefined;
  readonly rpc: string | undefined;
  /** The name its client gave, here or as its session began. */
  readonly client: string | undefined;
}

/** The tool a request called, by githost's name for it, and why it refused; null when it did what was asked. */
interface NotedTool {
  readonly tool: string | null;
  readonly refused: string | null;
}

const noted = new WeakMap<Request, Noted>();
const notedTools = new WeakMap<Request, NotedTool>();

/** A client's name is its own words: what isn't a plain name goes unsaid. */
const CLIENT = /^[\w .:/@()-]{1,64}$/;

/** A refusal's type, as githost names them. */
const REFUSAL = /^[a-z][a-z0-9-]{0,63}$/;

/** Note who made `request` and what it called, for its line. */
function noteCaller(
  request: Request,
  principal: Principal | undefined,
  rpc: string | undefined,
  client: string | undefined,
): void {
  noted.set(request, { principal, rpc, client });
}

/** Note the name `request`'s session has for its client, where the request itself gave none. */
function noteClient(request: Request, client: string): void {
  const n = noted.get(request);
  if (n !== undefined && n.client === undefined && client !== "")
    noted.set(request, { ...n, client });
}

/** Note the tool `request` called, and its refusal's `type` or status; undefined when it didn't refuse. */
function noteTool(
  request: Request,
  tool: string | null,
  refused?: { readonly type?: unknown; readonly status?: unknown },
): void {
  notedTools.set(request, {
    tool,
    refused: refused === undefined ? null : refusalWord(refused),
  });
}

function refusalWord({
  type,
  status,
}: {
  readonly type?: unknown;
  readonly status?: unknown;
}): string {
  if (typeof type === "string" && REFUSAL.test(type)) return type;
  return typeof status === "number" ? String(status) : "error";
}

/** `request`'s log line, answered `status`. */
function requestLine(
  request: Request,
  status: number,
): Record<string, string | number | boolean | null> {
  const n = noted.get(request);
  const p = n?.principal;
  const t = notedTools.get(request);
  return {
    front: "mcp",
    method: request.method,
    path: new URL(request.url).pathname,
    status,
    rpc: n?.rpc ?? null,
    caller: p?.kind ?? "unauthenticated",
    id: p?.id ?? null,
    login: p?.login ?? null,
    owner: p?.owner ?? null,
    client:
      n?.client === undefined
        ? null
        : CLIENT.test(n.client)
          ? n.client
          : "other",
    // A person by an app they connected, and not by a token of theirs.
    connected: p?.credential.kind === "connector",
    ...(t === undefined ? {} : { tool: t.tool, refused: t.refused }),
  };
}

export { noteCaller, noteClient, noteTool, requestLine };
