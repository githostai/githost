// Whether sign-in still works on the instance being deployed: a real token answers `GET /api/v3/user` 200
// through the public edge, and sealed calls answer too, after each Worker's upload and through the changeover
// after the last. The deploy says so when it stops. Nothing goes back by itself: a deploy is mended by the next.
//
// Why: on 2026-12-17 a deploy made every Account object answer 404 (it read a column its own migration hadn't
// added yet), so every token, the owner's, devices' and agents', read as bad_credentials. Durable Objects
// keep their earlier code for up to five minutes after an upload (Cloudflare's deferred code updates), so a
// fault that only the new objects have shows late: it keeps asking through that window, not only once per upload.
//
// The token is the deploying agent's own (live-check.ts gitToken), held in memory for the requests
// only: never printed, logged or written.

import { execFile } from "node:child_process";
import { callTool, type Checked } from "./live-check.ts";

/** How long it keeps asking after the last upload: the objects' five minutes and a margin. */
export const CHANGEOVER_MS = 6 * 60_000;

/** How often it asks while it watches. */
export const ASK_EVERY_MS = 15_000;

/** Failures in a row that mean sign-in is broken: one is a blip, two in 15 s aren't. */
export const FAILURES = 2;

/**
 * Asks in a row that say nothing about sign-in (a spent request limit) before it stops waiting for a real
 * answer: two minutes at its pace. It then says so, loudly.
 */
export const UNSURE = 8;

/**
 * Whether a failed ask says nothing about sign-in: the instance limited the requests (429). What December 17's
 * fault answered, 404 to every token, is still a failure.
 */
export const unsure = (c: Checked): boolean =>
  !c.ok && /^HTTP 429\b/.test(c.detail);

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
  readonly now?: (() => number) | undefined;
  readonly wait?: ((ms: number) => Promise<void>) | undefined;
}

/**
 * Asks until `forMs` has passed (at least once), and answers the failing check once
 * FAILURES asks in a row have failed, or undefined when sign-in held. With `forMs` 0 it asks
 * once, and again after `everyMs` only if that failed. An ask that's `unsure` counts neither way: it asks
 * again, until UNSURE of them in a row, when it gives up saying so and answers undefined.
 */
export async function askSignIn(
  ports: AskPorts,
  options: { readonly forMs: number; readonly everyMs: number },
): Promise<Checked | undefined> {
  const now = ports.now ?? Date.now;
  const wait =
    ports.wait ??
    ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const end = now() + options.forMs;
  let inARow = 0;
  let unsureInARow = 0;
  for (;;) {
    const c = await ports.probe();
    if (unsure(c)) {
      unsureInARow += 1;
      ports.say(
        `  sign-in can't be told (${unsureInARow} in a row): ${c.name}, ${c.detail}`,
      );
      if (unsureInARow >= UNSURE) {
        ports.say(
          "  !! the instance kept limiting these requests: sign-in is UNCHECKED. Sign in yourself now.",
        );
        return undefined;
      }
      await wait(options.everyMs);
      continue;
    }
    unsureInARow = 0;
    if (c.ok) {
      inARow = 0;
      if (now() >= end) return undefined;
    } else {
      inARow += 1;
      ports.say(
        `  sign-in failed (${inARow} in a row): ${c.name}, ${c.detail}`,
      );
      if (inARow >= FAILURES) return c;
    }
    await wait(options.everyMs);
  }
}

/** The repository the sealed calls read: any the deploying agent may read. */
export const SEALED_REPO = "githost/program";

/**
 * Sealed calls, one through each Worker that checks a seal: MCP `whoami` (gh-mcp, gh-auth), MCP
 * `read_file` of a repository (gh-mcp to gh-repo), and `git ls-remote` with git's own credential
 * (gh-git to gh-repo). On 2026-12-17 at 11:08 a deploy built from a plan's instance.json gave
 * gh-repo another key set: whoami still answered while every repository call and git fetch was
 * refused, "The seal's signature doesn't verify". `/api/v3/user` alone saw nothing. Any commit
 * answers: through a changeover both are live.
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
