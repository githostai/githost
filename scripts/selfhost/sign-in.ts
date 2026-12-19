// Whether sign-in works on the instance being deployed: a real token answers `GET /api/v3/user` 200
// through the public edge, and sealed calls answer too, after each Worker's upload. Nothing goes back by
// itself: a deploy that breaks it is mended by the next.
//
// Why: on 2026-12-17 a deploy made every Account object answer 404 (it read a column its own migration hadn't
// added yet), so every token, the owner's, devices' and agents', read as bad_credentials. Durable Objects
// keep their earlier code for up to five minutes after an upload (Cloudflare's deferred code updates), so a
// fault that only the moved objects have can show after the deploy has ended.
//
// The token is the deploying agent's own, from git's credential helper for the host, held in memory for the
// requests only: never printed, logged or written.

import { execFile, spawnSync } from "node:child_process";

/** How long before a failed ask is asked again: one failure is a blip, two in 15 s aren't. */
const AGAIN_MS = 15_000;

/** One check's outcome, with a line to say either way. */
export interface Checked {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

/** The token git's credential helper holds for `https://<host>`, or undefined when it has none. */
export function gitToken(host: string): string | undefined {
  const fill = spawnSync("git", ["credential", "fill"], {
    input: `protocol=https\nhost=${host}\n\n`,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (fill.status !== 0) return undefined;
  const password = /^password=(.+)$/m.exec(fill.stdout)?.[1];
  return password !== undefined && password !== "" ? password : undefined;
}

/** What a tools/call answered: the tool's text, or why there was none. */
export type ToolAnswer =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly detail: string };

/** A JSON-RPC answer's tool text, or why it isn't one. */
export function toolAnswer(status: number, body: string): ToolAnswer {
  if (status !== 200)
    return { ok: false, detail: `HTTP ${status}: ${body.slice(0, 200)}` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, detail: `not JSON: ${body.slice(0, 200)}` };
  }
  if (typeof parsed !== "object" || parsed === null)
    return { ok: false, detail: "not a JSON-RPC answer" };
  if ("error" in parsed)
    return {
      ok: false,
      detail: `JSON-RPC error: ${JSON.stringify(parsed.error).slice(0, 200)}`,
    };
  const result = "result" in parsed ? parsed.result : undefined;
  if (typeof result !== "object" || result === null)
    return { ok: false, detail: "no result" };
  const content = "content" in result ? result.content : undefined;
  const first = Array.isArray(content) ? (content[0] as unknown) : undefined;
  const text =
    typeof first === "object" && first !== null && "text" in first
      ? first.text
      : undefined;
  if (typeof text !== "string") return { ok: false, detail: "no text" };
  if ("isError" in result && result.isError === true)
    return { ok: false, detail: text.slice(0, 200) };
  return { ok: true, text };
}

/** Calls one MCP tool at `https://mcp.<host>/mcp` as the token's agent (an agent has no session). */
export async function callTool(
  host: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolAnswer> {
  const r = await fetch(`https://mcp.${host}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
    signal: AbortSignal.timeout(30_000),
  }).catch((error: unknown) => String(error));
  if (typeof r === "string") return { ok: false, detail: r };
  return toolAnswer(r.status, await r.text());
}

/**
 * Whether a failed ask says nothing about sign-in: the instance limited the requests (429). What December 17's
 * fault answered, 404 to every token, is still a failure.
 */
const unsure = (c: Checked): boolean => !c.ok && /^HTTP 429\b/.test(c.detail);

/** One ask: `GET https://<host>/api/v3/user` with the token, which must answer 200 and a login. */
export async function checkUser(host: string, token: string): Promise<Checked> {
  const name = "GET /api/v3/user";
  let r: Response;
  try {
    r = await fetch(`https://${host}/api/v3/user`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        "user-agent": "githost-selfhost-sign-in",
      },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    return { name, ok: false, detail: `no answer: ${String(error)}` };
  }
  const body = await r.text();
  if (r.status !== 200)
    return {
      name,
      ok: false,
      detail: `HTTP ${r.status}: ${body.slice(0, 200)}`,
    };
  let login: unknown;
  try {
    const parsed: unknown = JSON.parse(body);
    login =
      typeof parsed === "object" && parsed !== null && "login" in parsed
        ? parsed.login
        : undefined;
  } catch {
    return { name, ok: false, detail: `200, not JSON: ${body.slice(0, 200)}` };
  }
  if (typeof login !== "string" || login === "")
    return { name, ok: false, detail: "200 without a login" };
  // The login is said, so whoever deploys sees whose sign-in is checked.
  return { name, ok: true, detail: `200, signed in as ${login}` };
}

export interface AskPorts {
  readonly probe: () => Promise<Checked>;
  readonly say: (line: string) => void;
  readonly wait?: ((ms: number) => Promise<void>) | undefined;
}

/**
 * Asks once, and once more when that fails: the failing check, or undefined when sign-in works. A second
 * answer that says nothing about sign-in (a spent request limit) fails nothing, and is said.
 */
export async function askSignIn(ports: AskPorts): Promise<Checked | undefined> {
  const wait =
    ports.wait ??
    ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const first = await ports.probe();
  if (first.ok) return undefined;
  ports.say(`  sign-in failed, asking again: ${first.name}, ${first.detail}`);
  await wait(AGAIN_MS);
  const second = await ports.probe();
  if (second.ok) return undefined;
  if (!unsure(second)) return second;
  ports.say(
    `  !! sign-in is UNCHECKED: ${second.name}, ${second.detail}. Sign in yourself now.`,
  );
  return undefined;
}

/** The repository the sealed calls read: any the deploying agent may read. */
export const SEALED_REPO = "githost/program";

/**
 * Sealed calls, one through each Worker that checks a seal: MCP `whoami` (gh-mcp, gh-auth), MCP
 * `read_file` of a repository (gh-mcp to gh-repo), and `git ls-remote` with git's own credential
 * (gh-git to gh-repo). On 2026-12-17 at 11:08 a deploy built from a plan's instance.json gave
 * gh-repo another key set: whoami still answered while every repository call and git fetch was
 * refused, "The seal's signature doesn't verify". `/api/v3/user` alone saw nothing.
 */
export async function checkSealed(
  host: string,
  token: string,
  ports: {
    tool: typeof callTool;
    lsRemote: (url: string) => Promise<{ ok: boolean; detail: string }>;
  } = { tool: callTool, lsRemote: gitLsRemote },
): Promise<Checked> {
  const who = await ports.tool(host, token, "whoami", {});
  if (!who.ok) return { name: "MCP whoami", ok: false, detail: who.detail };
  const read = await ports.tool(host, token, "read_file", {
    repo: SEALED_REPO,
    path: "README.md",
    end_line: 1,
  });
  if (!read.ok)
    return {
      name: `MCP read_file ${SEALED_REPO}`,
      ok: false,
      detail: read.detail,
    };
  const ls = await ports.lsRemote(`https://${host}/${SEALED_REPO}`);
  if (!ls.ok)
    return {
      name: `git ls-remote ${SEALED_REPO}`,
      ok: false,
      detail: ls.detail,
    };
  return {
    name: "sealed calls",
    ok: true,
    detail: "whoami, read_file, ls-remote",
  };
}

/** `git ls-remote <url> HEAD` with git's own credential for the host, within 30 s. */
export function gitLsRemote(
  url: string,
): Promise<{ ok: boolean; detail: string }> {
  return new Promise((done) => {
    execFile(
      "git",
      ["ls-remote", url, "HEAD"],
      { timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      (error, _stdout, stderr) => {
        const said = stderr.trim().slice(0, 200);
        done(
          error === null
            ? { ok: true, detail: "answered" }
            : { ok: false, detail: said !== "" ? said : error.message },
        );
      },
    );
  });
}
/** Sign-in and a sealed call, in that order: the first that fails is the answer. */
export async function checkSignedIn(
  host: string,
  token: string,
  checks: {
    user: (host: string, token: string) => Promise<Checked>;
    sealed: (host: string, token: string) => Promise<Checked>;
  } = { user: checkUser, sealed: checkSealed },
): Promise<Checked> {
  const u = await checks.user(host, token);
  return u.ok ? checks.sealed(host, token) : u;
}
