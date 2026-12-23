// A machine, from its page's island (lib/machine.ts says what each op answers): `GET|PUT
// /-/machine/<op>?agent=<owner/name>&…` for an agent's, `?codespace=<name>&…` for the viewer's own codespace,
// same origin only. A shell is a WebSocket upgrade passed through to
// the container, so the answer is rebuilt only to make its headers the page's own.
//
// Bounds, in subrequests: 2 (lib/machine.ts), plus the middleware's.
import { HttpError } from "@githost/lib/http-error";
import type { APIRoute } from "astro";
import {
  codespaceCall,
  codespacePortsCall,
  isMachineCall,
  machineCall,
  portsCall,
  sameOrigin,
  startCodespace,
  tunnelCall,
  wakeMachine,
} from "../../../lib/machine";
import { changeOwn } from "../../../lib/account/codespaces";
import { ownMachineLimit } from "../../../lib/account/machine-limit";
import { writeToAgent } from "../../../lib/account/write-to";
import { VERSION_HEADER } from "../../../lib/newer";
import { SEND_ID } from "../../../lib/sent";
import { webVersion } from "../../../lib/web-version";
import {
  agentsThere,
  ownCodespace,
  settleHeld,
} from "../../../lib/own-codespace";
import { isOwnName } from "@githost/rest/own-codespaces";

/** The most a message says, as its box on the agent's page. */
const MOST_WRITTEN = 16_384;

const refuse = (status: number, message: string, type?: string): Response =>
  new Response(JSON.stringify({ message, type }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

/**
 * `GET /-/machine/tunnel?agent=` or `?codespace=`: `gh codespace ssh` and `cp`'s Dev Tunnels relay (the codespace's
 * `clientRelayUri`), a WebSocket whose only credential is the `connect` tunnel token in
 * `Authorization: Tunnel …`. Not a page's call: no session, and so no same-origin check, which guards a
 * cookie this never reads. Bounds: 2, as the page's calls.
 */
async function relay(
  url: URL,
  request: Request,
  locals: App.Locals,
): Promise<Response> {
  if (
    request.method !== "GET" ||
    request.headers.get("upgrade") !== "websocket"
  )
    return refuse(426, "A codespace's tunnel is a WebSocket");
  const [scheme = "", token = ""] = (
    request.headers.get("authorization") ?? ""
  ).split(" ");
  if (scheme !== "Tunnel" || token === "") return refuse(401, "Not authorized");
  // An agent's machine by its agent's name, or a person's own codespace by its own.
  const codespace = url.searchParams.get("codespace");
  const agent = url.searchParams.get("agent") ?? "";
  const which = codespace ?? agent;
  if (
    codespace !== null
      ? !isOwnName(codespace)
      : !/^[^/\s]+\/[^/\s]+$/.test(agent)
  )
    return refuse(400, "agent is <owner>/<name>, or codespace its name");
  // Nothing else records how a relay was answered, so a refused one and one never dialed look alike (#683).
  const said = (status: number, why: string): void => {
    console.log("machine/tunnel:", which, status, why);
  };
  try {
    const res = await tunnelCall(locals.services, which, token);
    const webSocket: unknown = Reflect.get(res, "webSocket");
    said(res.status, webSocket === null ? "no socket" : "");
    if (res.status === 101 && webSocket !== null && webSocket !== undefined) {
      const protocol = res.headers.get("sec-websocket-protocol");
      return new Response(null, {
        status: 101,
        webSocket,
        ...(protocol === null
          ? {}
          : { headers: { "sec-websocket-protocol": protocol } }),
      } as ResponseInit);
    }
    return refuse(res.status === 101 ? 502 : res.status, "Not available");
  } catch (e) {
    said(
      e instanceof HttpError ? e.status : 500,
      e instanceof HttpError ? (e.type ?? e.message) : String(e),
    );
    if (e instanceof HttpError && e.status < 500)
      return refuse(e.status, e.message);
    throw e;
  }
}

/** `GET /-/machine/agents?codespace=`: who's at work in the viewer's own codespace. Bounds: 3. */
async function agents(
  url: URL,
  request: Request,
  locals: App.Locals,
): Promise<Response> {
  if (!sameOrigin(request, url.origin))
    return refuse(403, "Only githost's own pages ask this");
  if (locals.me === null) return refuse(401, "Sign in first");
  const name = url.searchParams.get("codespace") ?? "";
  if (!isOwnName(name)) return refuse(400, "codespace is its name");
  const c = await ownCodespace(locals.services, name);
  if (c === undefined) return refuse(404, "Not found");
  const place = url.searchParams.get("place");
  return Response.json(await agentsThere(locals.services, c, place), {
    headers: { "cache-control": "no-store" },
  });
}

/**
 * `POST /-/machine/tell?agent=`, `{text, sentId?}`: a message, sent once for its id, to the agent, as its own page's box sends one; who may is the
 * Inbox's to say. Bounds: 2 (writeToAgent).
 */
async function tell(
  url: URL,
  request: Request,
  locals: App.Locals,
): Promise<Response> {
  if (!sameOrigin(request, url.origin))
    return refuse(403, "Only githost's own pages send this");
  if (locals.me === null) return refuse(401, "Sign in first");
  const agent = url.searchParams.get("agent") ?? "";
  if (!/^[^/\s]+\/[^/\s]+$/.test(agent))
    return refuse(400, "agent is <owner>/<name>");
  const body: unknown = await request.json().catch(() => null);
  const text: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "text")
      : undefined;
  if (typeof text !== "string" || text.length > MOST_WRITTEN)
    return refuse(422, "text is what to say, 16,384 characters at most");
  const form = new FormData();
  form.set("action", "message");
  form.set("text", text);
  const sentId: unknown = Reflect.get(Object(body), "sentId");
  if (typeof sentId === "string") form.set(SEND_ID, sentId);
  const written = await writeToAgent(locals.services, agent, form);
  if (written === null) return refuse(400, "Nothing to send");
  if ("failed" in written) return refuse(422, written.failed);
  return Response.json(written, { headers: { "cache-control": "no-store" } });
}

/**
 * `GET /-/machine/crashes?codespace=`: the times the viewer's own codespace stopped with nobody asking, that they
 * haven't put away. `POST …&seen=<at>` puts away that one and those before it. Bounds: 1.
 */
async function crashes(
  url: URL,
  request: Request,
  locals: App.Locals,
): Promise<Response> {
  if (!sameOrigin(request, url.origin))
    return refuse(403, "Only githost's own pages ask this");
  if (locals.me === null) return refuse(401, "Sign in first");
  const name = url.searchParams.get("codespace") ?? "";
  if (!isOwnName(name)) return refuse(400, "codespace is its name");
  const headers = { "cache-control": "no-store" };
  if (request.method === "GET") {
    const c = await ownCodespace(locals.services, name);
    if (c === undefined) return refuse(404, "Not found");
    return Response.json(c.crashes, { headers });
  }
  const seen = Number(url.searchParams.get("seen") ?? "");
  if (!Number.isSafeInteger(seen) || seen <= 0)
    return refuse(400, "seen is when the newest one shown stopped");
  try {
    await changeOwn(locals.services, name, {
      crashesSeen: seen,
      evenIfDue: false,
    });
    return new Response(null, { status: 204, headers });
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return refuse(e.status, e.message, e.type);
    throw e;
  }
}

/**
 * `GET /-/machine/unsaved?codespace=`: whether the disk of the viewer's own codespace can't be saved now;
 * `{"unsaved": null}` where it can. Bounds: 1.
 */
async function unsaved(
  url: URL,
  request: Request,
  locals: App.Locals,
): Promise<Response> {
  if (!sameOrigin(request, url.origin))
    return refuse(403, "Only githost's own pages ask this");
  if (locals.me === null) return refuse(401, "Sign in first");
  const name = url.searchParams.get("codespace") ?? "";
  if (!isOwnName(name)) return refuse(400, "codespace is its name");
  const c = await ownCodespace(locals.services, name);
  if (c === undefined) return refuse(404, "Not found");
  return Response.json(
    { unsaved: c.unsaved },
    { headers: { "cache-control": "no-store" } },
  );
}

/**
 * `GET /-/machine/limit?codespace=`: the month's limit the viewer's own account has reached, for the open page of one of
 * their codespaces; `{"limit": null}` where it hasn't. Bounds: 1.
 */
async function limit(
  url: URL,
  request: Request,
  locals: App.Locals,
): Promise<Response> {
  if (!sameOrigin(request, url.origin))
    return refuse(403, "Only githost's own pages ask this");
  if (locals.me === null) return refuse(401, "Sign in first");
  return Response.json(
    { limit: (await ownMachineLimit(locals.services)) ?? null },
    { headers: { "cache-control": "no-store" } },
  );
}

/** An agent held in the viewer's own codespace goes on, or its session ends. Bounds: 4. */
async function settle(
  what: "go-on" | "end",
  url: URL,
  request: Request,
  locals: App.Locals,
): Promise<Response> {
  if (!sameOrigin(request, url.origin))
    return refuse(403, "Only githost's own pages ask this");
  if (locals.me === null) return refuse(401, "Sign in first");
  const name = url.searchParams.get("codespace") ?? "";
  if (!isOwnName(name)) return refuse(400, "codespace is its name");
  const c = await ownCodespace(locals.services, name);
  if (c === undefined) return refuse(404, "Not found");
  try {
    await settleHeld(
      locals.services,
      c,
      url.searchParams.get("session") ?? "",
      what,
    );
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return refuse(e.status, e.message, e.type);
    throw e;
  }
  return new Response(null, {
    status: 202,
    headers: { "cache-control": "no-store" },
  });
}

const handle: APIRoute = async ({ params, url, request, locals }) => {
  const op = params.op ?? "";
  if (op === "unsaved" && request.method === "GET")
    return await unsaved(url, request, locals);
  if (op === "crashes" && request.method === "GET")
    return await crashes(url, request, locals);
  if (op === "limit" && request.method === "GET")
    return await limit(url, request, locals);
  if (op === "agents" && request.method === "GET")
    return await agents(url, request, locals);
  if (op === "tunnel") return await relay(url, request, locals);
  if (!isMachineCall(op, request.method)) return refuse(404, "Not found");
  if (!sameOrigin(request, url.origin))
    return refuse(403, "Only githost's own pages open a machine");
  if (locals.me === null) return refuse(401, "Sign in first");
  const codespace = url.searchParams.get("codespace");
  const agent = url.searchParams.get("agent") ?? "";
  if (codespace === null && !/^[^/\s]+\/[^/\s]+$/.test(agent))
    return refuse(400, "agent is <owner>/<name>");
  if (codespace !== null && !/^[^/\s]+$/.test(codespace))
    return refuse(400, "codespace is its name");
  try {
    const res =
      codespace !== null
        ? op === "ports"
          ? await codespacePortsCall(locals.services, codespace, request)
          : await codespaceCall(
              locals.services,
              codespace,
              op,
              request,
              locals.session,
            )
        : op === "ports"
          ? await portsCall(locals.services, agent, request)
          : await machineCall(
              locals.services,
              agent,
              op,
              request,
              locals.session,
            );
    // workerd's Response carries the socket; lib.dom's type doesn't name it.
    const webSocket: unknown = Reflect.get(res, "webSocket");
    if (res.status === 101 && webSocket !== null && webSocket !== undefined) {
      // The subprotocol the machine chose, as relay() passes it on: a socket that asked for one needs it back.
      const protocol = res.headers.get("sec-websocket-protocol");
      return new Response(null, {
        status: 101,
        webSocket,
        ...(protocol === null
          ? {}
          : { headers: { "sec-websocket-protocol": protocol } }),
      } as ResponseInit);
    }
    const headers = new Headers(res.headers);
    headers.set("cache-control", "no-store");
    if (op === "ports") {
      const version = webVersion(await locals.services.env());
      if (version !== undefined) headers.set(VERSION_HEADER, version);
    }
    // A file's bytes are never rendered as a page of githost's: shown as text, or downloaded.
    if (op === "file" || op === "tar") {
      headers.set("x-content-type-options", "nosniff");
      headers.set("content-security-policy", "sandbox; default-src 'none'");
      if (op === "tar" || url.searchParams.get("take") === "1") {
        const path = url.searchParams.get("path") ?? "";
        const base = path.split("/").filter(Boolean).pop() ?? "folder";
        const name = op === "tar" ? base + ".tar.gz" : base;
        headers.set(
          "content-disposition",
          "attachment; filename*=UTF-8''" + encodeURIComponent(name),
        );
      }
      if (op === "file" && request.method === "GET")
        headers.set("content-type", "application/octet-stream");
    }
    return new Response(res.body, { status: res.status, headers });
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return refuse(e.status, e.message, e.type);
    throw e;
  }
};

export const GET = handle;
export const PUT = handle;

/**
 * `POST /-/machine/wake?agent=`: its machine up for a visit, the agent left asleep. `?codespace=`: the viewer's own
 * codespace started, as opening it does, and what its person's Stop held stays held. `POST /-/machine/go-on` and `/end`,
 * `?codespace=&session=`: what an agent there was in the middle of goes on, or its session ends (settleHeld). 202.
 */
export const POST: APIRoute = async ({ params, url, request, locals }) => {
  if (params.op === "crashes") return await crashes(url, request, locals);
  if (params.op === "go-on" || params.op === "end")
    return await settle(params.op, url, request, locals);
  if (params.op === "tell") return await tell(url, request, locals);
  if (params.op !== "wake") return refuse(404, "Not found");
  if (!sameOrigin(request, url.origin))
    return refuse(403, "Only githost's own pages wake a machine");
  if (locals.me === null) return refuse(401, "Sign in first");
  const codespace = url.searchParams.get("codespace");
  const agent = url.searchParams.get("agent") ?? "";
  if (codespace === null && !/^[^/\s]+\/[^/\s]+$/.test(agent))
    return refuse(400, "agent is <owner>/<name>");
  if (codespace !== null && !/^[^/\s]+$/.test(codespace))
    return refuse(400, "codespace is its name");
  try {
    if (codespace === null) await wakeMachine(locals.services, agent);
    else
      await startCodespace(
        locals.services,
        codespace,
        url.searchParams.get("locked") === "start",
      );
    return new Response(null, {
      status: 202,
      headers: { "cache-control": "no-store" },
    });
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return refuse(e.status, e.message, e.type);
    throw e;
  }
};
