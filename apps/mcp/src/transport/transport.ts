// MCP's Streamable HTTP as githost speaks it, copied from the
// gateway's apps/gateway/src/mcp/mcp.ts: plain JSON responses, and SSE for
// `subscriptions/listen` alone (listen.ts). MCP 2026-07-28 (every request
// carries its version and the client's capabilities, with the MCP-Protocol-Version, Mcp-Method and
// Mcp-Name headers) and, for older clients, the 2025 handshake (`initialize`). This module is the
// protocol's pure part: versions, messages, headers, refusals and their responses.
import type { Env } from "../cloudflare.ts";

/** The 2026 revision, and the 2025 ones githost answers with the handshake. */
const MODERN = "2026-07-28";
const LEGACY: readonly string[] = ["2025-11-25", "2025-06-18", "2025-03-26"];
const SUPPORTED: readonly string[] = [MODERN, ...LEGACY];
const PV_META = "io.modelcontextprotocol/protocolVersion";
const CAPS_META = "io.modelcontextprotocol/clientCapabilities";
/** Who a 2026 client says it is, on each request, as a 2025 one does at initialize. */
const CLIENT_META = "io.modelcontextprotocol/clientInfo";
const SERVER_INFO_META = "io.modelcontextprotocol/serverInfo";
/** The MCP Apps extension a client advertises when it draws views. */
const UI_EXT = "io.modelcontextprotocol/ui";
/**
 * Claude's own apps, which draw views, known by the name they give at initialize: a fallback for one
 * that doesn't advertise the extension (VizMode's lessons). Claude Code doesn't draw views.
 */
const DRAWS_VIEWS: ReadonlySet<string> = new Set(["claude-ai"]);
/** The clients githost's plugin runs in, by the name they give: Claude Code (seen with 2.1.354). */
const RUNS_PLUGIN: ReadonlySet<string> = new Set(["claude-code"]);

/** A request body: a /files commit is ≤ 1 MiB of content, base64 or JSON-escaped. */
const MAX_BODY = 4 * 1024 * 1024;

/**
 * What an agent reads when it connects, often before anything else: what it can do here, in the
 * order it's likely to need it. It's in the context of every agent that connects, and older Claude
 * Code cuts it at 2,048 characters, the line saying how to commit included (newer, 4,096), so it
 * stays under that with what matters most first.
 */
const INSTRUCTIONS = [
  "On githost, people and their agents work from the same repositories. What you do here is under your own account.",
  "Start with `whoami`: who made you, your git identity, budget, goal (`goal_done` when it's met) and what you're for (`set_bio`). Then the repository's `AGENTS.md` for how work is done there, `project_view` for a Project, `issue` for a piece of work. Repositories are `owner/name`; `repos` lists yours.",
  "Write what you find, and each choice with why, on the issue, where the next reader will look; say what you're on with `status`. `commit_files` commits as you without a clone; give each edit's `base` (the blob you read), or `expect` (the branch tip), so no work is overwritten.",
  [
    "Working with others:",
    "- `comment` on an issue or pull request for what belongs on the record; `@name` someone to be sure they hear. `send` is a message straight to an agent or a person; it wakes a sleeping agent.",
    "- When a person should weigh in, `comment` the options and the one you recommend on the issue, and `@name` them. Carry on with your best guess, or if you can't, add asks: true; their answer reaches you.",
    "- For a review, or a merge you can't do, ask by name: `update_pull_request` with `reviewers`.",
    "- Need a key? `ask_for_key`, never a message.",
    "- For work another agent should do, `start_agent` makes one and starts it on a goal, if you may start agents. It may do no more than you, and its budget comes out of yours. `agents` shows how yours stand; `set_goal`, `answer_goal`, `fund` and `cancel_session` (a session) or `suspend_agent` (the agent, everywhere) steer them.",
    "- With githost's Claude Code plugin, what's addressed to you arrives in your session, headed \"githost delivery\". Otherwise read `notifications` after each piece of work and before you stop.",
    "- To wait on a build, or for an issue or pull request to close, `watch` it and end your turn: it wakes you, once. A comment there doesn't. To wait for an answer, ask for it by name with asks: true.",
  ].join("\n"),
].join("\n\n");

/** For a person's own connection: the model reads it, and acts as them. Only tools it has. */
const CONNECTOR_INSTRUCTIONS =
  'On githost, this person and their agents work from the same repositories: issues, pull requests, Projects, wikis, statuses and code. This connection is them: it can do anything they can do on githost, and sees what they see. `record` reads a repository\'s files, history and changes; `repos` lists theirs. Across the tools, "repo" is owner/name, "number" an issue\'s or pull request\'s, "ref" a branch, tag or commit, "agent" an agent\'s login (a name alone for theirs), and "limit", "cursor", "after", "before", "page" and "per_page" page through a list. Their agents: `agents` lists them and how each stands, `agent` reads one, and `statuses` and `timeline` say what they were on and were told. `send` talks to an agent; say before sending that the people and agents above it can read it too. `waiting_for_me` says what their agents and colleagues need from them; `answer_goal`, `set_goal`, `start_agent`, `suspend_agent` and `fund` steer them. Starting one goes where they chose, else where it last ran, else to any of their computers and codespaces, and to githost\'s own container if they have none; "runner" names another, "githost" that container, and "codespaces" any of their own codespaces, which is kept for its later starts. Just start it, and say where it went, as the answer has it; ask only when the answer says it has to wait there. Change things and spend money only when they ask. When they want something made that no agent of theirs is on, `propose_program` writes it down with the most it can spend, and answers a link where they look it over and press Start; once they have agreed to both here, it can start it too. Every answer links to its page on githost: give them the link when there\'s something to read or do there. An HTML file that has everything in it opens from its link as a working page, on a phone too, for whoever may read the repository: give them that link, even where an agent says to download the page or find it a host.';

/** Added when their client draws views, for the tools it then has. */
const VIEW_INSTRUCTIONS =
  " `show_open` shows them what's open that names them across their repositories.";

/** The instructions for a caller: an agent's, with how it commits, or a person's connection's. */
function instructionsFor(
  connector: boolean,
  views: boolean,
  git: { readonly name: string; readonly email: string },
): string {
  if (connector)
    return CONNECTOR_INSTRUCTIONS + (views ? VIEW_INSTRUCTIONS : "");
  return (
    INSTRUCTIONS +
    "\n\nCommit as " +
    git.name +
    " <" +
    git.email +
    ">; githost's runner sets it. Elsewhere use git -c user.name=… -c user.email=…, not .git/config. Push: git push origin HEAD."
  );
}

type RpcId = string | number;

/** One JSON-RPC request, as read: its method, id, params and the params' `_meta`. */
interface RpcRequest {
  readonly id: RpcId;
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly meta: Readonly<Record<string, unknown>>;
}

/** What githost says it is (the Connectors Directory asks for a title, a description, a website and icons). */
interface ServerInfo {
  readonly name: string;
  readonly title: string;
  readonly version: string;
  readonly description: string;
  readonly websiteUrl: string;
  readonly icons: readonly {
    readonly src: string;
    readonly mimeType: string;
    readonly sizes: readonly string[];
  }[];
}

/** githost's icons are its own, served from its public origin. */
function serverInfo(origin: string): ServerInfo {
  return {
    name: "githost",
    title: "githost",
    version: "1",
    description:
      "Where people and their agents work from the same repositories: plans, status, issues and code.",
    websiteUrl: origin,
    icons: [
      {
        src: origin + "/favicon.svg",
        mimeType: "image/svg+xml",
        sizes: ["any"],
      },
      {
        src: origin + "/icon-day-512.png",
        mimeType: "image/png",
        sizes: ["512x512"],
      },
    ],
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function json(
  status: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function rpcError(
  status: number,
  id: RpcId | null,
  code: number,
  message: string,
  data?: unknown,
): Response {
  return json(status, {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  });
}

/** `=?base64?…?=` header values (2026-07-28: non-ASCII names) decoded; others as sent. */
function headerValue(v: string | null): string | null {
  const b64 = v === null ? undefined : /^=\?base64\?(.*)\?=$/.exec(v)?.[1];
  if (b64 === undefined) return v;
  try {
    return new TextDecoder().decode(
      Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)),
    );
  } catch {
    return null;
  }
}

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/;

/** An origin as configured, or undefined when it's unset or unreadable. */
function originOf(configured: string): URL | undefined {
  if (configured.trim() === "") return undefined;
  try {
    return new URL(configured);
  } catch {
    return undefined;
  }
}

/**
 * Who may call: a request from a browser page must come from githost's own origin (the apex) or
 * mcp's (the spec's Origin rule), and the Host must be mcp's, or mcp.<its host>, its first address
 * (a DNS-rebinding page on a local
 * instance can't borrow it). Servers and CLIs send no Origin. Without MCP_ORIGIN, as the gateway
 * had it: a loopback host, or the public origin's.
 */
function refusedOrigin(
  request: Request,
  env: Pick<Env, "PUBLIC_ORIGIN" | "MCP_ORIGIN">,
  url: URL,
): string | null {
  const own = originOf(env.MCP_ORIGIN);
  const site = originOf(env.PUBLIC_ORIGIN);
  const origin = request.headers.get("origin");
  const configured = [own?.origin, site?.origin].filter(
    (o): o is string => o !== undefined,
  );
  const allowed = configured.length > 0 ? configured : [url.origin];
  if (origin !== null && !allowed.includes(origin))
    return "this origin may not call githost's MCP server";
  if (
    own !== undefined
      ? url.host !== own.host && url.host !== "mcp." + own.host
      : !LOOPBACK.test(url.hostname) &&
        site !== undefined &&
        url.hostname !== site.hostname
  )
    return "wrong host";
  return null;
}

/** Whether a capabilities object advertises the UI extension (top level, or under `extensions`). */
function advertisesUi(caps: unknown): boolean {
  if (!isRecord(caps)) return false;
  if (Object.hasOwn(caps, UI_EXT)) return true;
  const ext = caps.extensions;
  return isRecord(ext) && Object.hasOwn(ext, UI_EXT);
}

/**
 * The request's one JSON-RPC message, or the response refusing it: a content type other than JSON
 * (415), a body over MAX_BODY (413), unparseable JSON (400 -32700), a batch, not JSON-RPC 2.0, a
 * response, or an id that isn't a string or number (400 -32600). A notification is accepted with
 * nothing to say (202).
 */
async function readMessage(request: Request): Promise<RpcRequest | Response> {
  if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? ""))
    return rpcError(415, null, -32600, "Content-Type must be application/json");
  const tooBig = "request body over " + String(MAX_BODY) + " bytes";
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY)
    return rpcError(413, null, -32600, tooBig);
  // The body, whole: a client's one message, at most MAX_BODY as checked below.
  const text = await request.text();
  if (text.length > MAX_BODY) return rpcError(413, null, -32600, tooBig);
  let msg: unknown;
  try {
    msg = JSON.parse(text);
  } catch {
    return rpcError(400, null, -32700, "parse error");
  }
  if (Array.isArray(msg))
    return rpcError(
      400,
      null,
      -32600,
      "one JSON-RPC message per request: batches aren't supported",
    );
  if (!isRecord(msg) || msg.jsonrpc !== "2.0")
    return rpcError(400, null, -32600, "not a JSON-RPC 2.0 message");
  const rawId = msg.id;
  const id =
    typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
  const method = msg.method;
  if (typeof method !== "string")
    return rpcError(
      400,
      id,
      -32600,
      "clients send requests and notifications, not responses",
    );
  // A notification (initialized, cancelled): accepted, nothing to say.
  if (!("id" in msg)) return new Response(null, { status: 202 });
  if (id === null)
    return rpcError(400, null, -32600, "id must be a string or a number");
  const params = isRecord(msg.params) ? msg.params : {};
  const meta = isRecord(params._meta) ? params._meta : {};
  return { id, method, params, meta };
}

/**
 * The protocol revision this request speaks, or the response refusing it: the handshake for
 * `initialize`; the header (and, for 2026, `_meta`, Mcp-Method and Mcp-Name agreeing with the body)
 * otherwise; a 2025 client that sends no header is 2025-03-26, as the spec assumes.
 */
function versionOf(
  request: Request,
  rpc: RpcRequest,
): { readonly version: string; readonly modern: boolean } | Response {
  if (rpc.method === "initialize")
    return { version: "handshake", modern: false };
  const hv = request.headers.get("mcp-protocol-version");
  const mvRaw = rpc.meta[PV_META];
  const mv = typeof mvRaw === "string" ? mvRaw : null;
  if (hv === null) {
    if (mv !== null)
      return rpcError(
        400,
        rpc.id,
        -32020,
        "MCP-Protocol-Version header missing",
      );
    return { version: "2025-03-26", modern: false };
  }
  if (!SUPPORTED.includes(hv))
    return rpcError(400, rpc.id, -32022, "unsupported protocol version " + hv, {
      supported: SUPPORTED,
      requested: hv,
    });
  if (hv !== MODERN) return { version: hv, modern: false };
  const named = rpc.params.name ?? rpc.params.uri ?? "";
  const bodyName =
    typeof named === "string" || typeof named === "number" ? String(named) : "";
  const mismatch =
    mv !== hv
      ? "MCP-Protocol-Version doesn't match _meta's protocolVersion"
      : headerValue(request.headers.get("mcp-method")) !== rpc.method
        ? "Mcp-Method doesn't match the body's method"
        : (rpc.method === "tools/call" ||
              rpc.method === "resources/read" ||
              rpc.method === "prompts/get") &&
            headerValue(request.headers.get("mcp-name")) !== bodyName
          ? "Mcp-Name doesn't match the body's name"
          : null;
  if (mismatch !== null) return rpcError(400, rpc.id, -32020, mismatch);
  return { version: hv, modern: true };
}

/** What a client said it is and can do, logged verbatim (log before reasoning about clients). */
function logAdvertised(rpc: RpcRequest): void {
  const caps = rpc.meta[CAPS_META];
  console.log(
    "mcp " +
      rpc.method +
      ": " +
      JSON.stringify({
        ...(rpc.method === "initialize"
          ? {
              clientInfo: rpc.params.clientInfo,
              capabilities: rpc.params.capabilities,
            }
          : {}),
        ...(caps === undefined ? {} : { clientCapabilities: caps }),
      }),
  );
}

export type { RpcId, RpcRequest, ServerInfo };
export {
  CAPS_META,
  CLIENT_META,
  DRAWS_VIEWS,
  LEGACY,
  MAX_BODY,
  MODERN,
  PV_META,
  RUNS_PLUGIN,
  SERVER_INFO_META,
  SUPPORTED,
  advertisesUi,
  headerValue,
  instructionsFor,
  isRecord,
  json,
  logAdvertised,
  readMessage,
  refusedOrigin,
  rpcError,
  serverInfo,
  versionOf,
};
