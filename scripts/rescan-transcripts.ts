// Rescan every agent's stored transcripts for githost credentials, with the scanner as it is now
// (apps/auth/src/transcript/transcript-rescan-ops.ts): each agent's Account runs its rescan on its
// own queue, a part a message, so this only asks each to start, and later how far each is.
//
//   GITHOST=https://git.example.com GITHOST_TOKEN=<a site administrator's token> node scripts/rescan-transcripts.ts [--again] [--status]
//
// The agents are the accounts export's (GET /api/admin/export/accounts, a page of 500 at a time): every
// live owned agent, as `owner/name` with type "Bot". For each, POST /api/admin/accounts/:agent/
// transcripts/rescan starts its rescan when it has none (with --again, also when its last is done; one
// running is queued again). With --status it reads each one's (GET, starting nothing) instead. Either
// way it prints each agent's login and counts, then the totals: never a token, a session id or
// any transcript text.
import { parseArgs } from "node:util";

/** Where an agent's rescan stands, as its Account answers (auth's Session.TranscriptRescanState). */
interface RescanState {
  readonly startedAt: number;
  readonly doneAt: number | null;
  readonly session: string;
  readonly at: number;
  readonly redacted: number;
  readonly ended: number;
}

interface ExportedAccount {
  readonly name: string;
  readonly type: string;
}

/** Requests in flight at once: each is one Account's start, no more. */
const AT_ONCE = 8;

function env(name: string): string {
  const v = process.env[name];
  if (v === undefined || v === "") {
    console.error(
      "set GITHOST (the instance's URL) and GITHOST_TOKEN (a site administrator's token)",
    );
    process.exit(2);
  }
  return v;
}

async function call(
  base: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  return await fetch(new URL(path, base), {
    method,
    headers: {
      Authorization: "Bearer " + token,
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** Every agent's login, page by page (Link: rel="next"). */
async function agents(base: string, token: string): Promise<string[]> {
  const logins: string[] = [];
  let path: string | undefined = "/api/admin/export/accounts?limit=500";
  while (path !== undefined) {
    const r = await call(base, token, "GET", path);
    if (!r.ok)
      throw new Error("the accounts export answered " + String(r.status));
    const page = (await r.json()) as ExportedAccount[];
    for (const a of page) if (a.type === "Bot") logins.push(a.name);
    path = /<([^>]+)>;\s*rel="next"/.exec(r.headers.get("link") ?? "")?.[1];
  }
  return logins;
}

/** One agent's rescan: started (or re-armed), or only read; an error's status otherwise. */
async function one(
  base: string,
  token: string,
  login: string,
  status: boolean,
  again: boolean,
): Promise<RescanState | null | number> {
  const path =
    "/api/admin/accounts/" + encodeURIComponent(login) + "/transcripts/rescan";
  const r = status
    ? await call(base, token, "GET", path)
    : await call(base, token, "POST", path, again ? { again: true } : {});
  if (!r.ok) {
    await r.body?.cancel();
    return r.status;
  }
  return (await r.json()) as RescanState | null;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      status: { type: "boolean", default: false },
      again: { type: "boolean", default: false },
    },
  });
  const base = env("GITHOST");
  const token = env("GITHOST_TOKEN");
  const logins = await agents(base, token);
  const totals = {
    agents: logins.length,
    none: 0,
    running: 0,
    done: 0,
    failed: 0,
    redacted: 0,
    ended: 0,
  };
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const login = logins[next++];
      if (login === undefined) return;
      const state = await one(base, token, login, values.status, values.again);
      if (typeof state === "number") {
        totals.failed++;
        console.log(login + ": failed (" + String(state) + ")");
      } else if (state === null) {
        totals.none++;
        console.log(login + ": none");
      } else {
        if (state.doneAt === null) totals.running++;
        else totals.done++;
        totals.redacted += state.redacted;
        totals.ended += state.ended;
        console.log(
          login +
            ": " +
            (state.doneAt === null ? "running" : "done") +
            ", redacted " +
            String(state.redacted) +
            ", ended " +
            String(state.ended),
        );
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  console.log(
    "agents " +
      String(totals.agents) +
      ": " +
      String(totals.done) +
      " done, " +
      String(totals.running) +
      " running, " +
      String(totals.none) +
      " not started, " +
      String(totals.failed) +
      " failed; redacted " +
      String(totals.redacted) +
      ", ended " +
      String(totals.ended),
  );
  if (totals.failed > 0) process.exitCode = 1;
}

await main();
