// Rescan every agent's stored transcripts for githost credentials, with the scanner as it is now
// (apps/auth/src/transcript/transcript-rescan-ops.ts): each agent's Account runs its rescan on its
// own queue, a part a message, so this only asks each to start, and later how far each is.
//
//   GITHOST=https://git.example.com GITHOST_TOKEN=<a site administrator's token> node scripts/rescan-transcripts.ts [--again] [--status] [--holders]
//
// The agents are the accounts export's (GET /api/admin/export/accounts, a page of 500 at a time): every
// live owned agent, as `owner/name` with type "Bot". For each, POST /api/admin/accounts/:agent/
// transcripts/rescan starts its rescan when it has none (with --again, also when its last is done; one
// running is queued again). With --status it reads each one's (GET, starting nothing) instead. Either
// way it prints each agent's login and counts, then the totals: never a token, a session id or
// any transcript text.
//
// With --holders it reads each one's too, and prints instead the distinct (holder, kind) pairs its
// rescan found outside the agent's chain, across every agent: a line each with the holder's id, login
// and type (from the same export), the kind letter, and how many agents' transcripts held it; then
// how many pairs there are by type and kind. For site administrators only: ids and logins, never a
// token.
import { parseArgs } from "node:util";

/** Where an agent's rescan stands, as its Account answers (auth's Session.TranscriptRescanState). */
interface RescanState {
  readonly startedAt: number;
  readonly doneAt: number | null;
  readonly session: string;
  readonly at: number;
  readonly redacted: number;
  readonly ended: number;
  /** GET's only: whose credentials it found outside the agent's chain, and their kind letters. */
  readonly holders?: readonly { readonly id: number; readonly kind: string }[];
  readonly holders_more?: boolean;
}

interface ExportedAccount {
  readonly name: string;
  readonly id: number;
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
  // A 429 (githost's rate limits) waits as long as Retry-After says, then asks again.
  for (let tries = 1; ; tries++) {
    await paced();
    const r = await fetch(new URL(path, base), {
      method,
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (r.status !== 429 || tries >= MAX_TRIES) return r;
    await r.body?.cancel();
    await waitOut(r);
  }
}

/**
 * One request a PACE_MS across every worker: under githost's secondary rate limit (about 80 a
 * minute measured on githost.ai, 2026-12-19), so 429s are rare rather than the rule.
 */
const PACE_MS = 1000;
let nextAt = 0;
async function paced(): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + PACE_MS;
  if (at > now) await new Promise((done) => setTimeout(done, at - now));
}

/** How many times one request is asked, past 429s. */
const MAX_TRIES = 30;

/** Wait out a 429's Retry-After (seconds), 1 to 60. */
async function waitOut(r: Response): Promise<void> {
  const after = Number(r.headers.get("Retry-After") ?? "1");
  const s = Number.isFinite(after) ? Math.min(60, Math.max(1, after)) : 1;
  await new Promise((done) => setTimeout(done, s * 1000));
}

/** Every account the export lists, page by page (Link: rel="next"). */
async function accounts(
  base: string,
  token: string,
): Promise<ExportedAccount[]> {
  const all: ExportedAccount[] = [];
  let path: string | undefined = "/api/admin/export/accounts?limit=500";
  while (path !== undefined) {
    const r = await call(base, token, "GET", path);
    if (!r.ok)
      throw new Error("the accounts export answered " + String(r.status));
    all.push(...((await r.json()) as ExportedAccount[]));
    path = /<([^>]+)>;\s*rel="next"/.exec(r.headers.get("link") ?? "")?.[1];
  }
  return all;
}

/**
 * The distinct (holder, kind) pairs across every agent's rescan, a line each, and the counts by type
 * and kind. `states` are the agents' GET answers.
 */
function printHolders(
  everyone: readonly ExportedAccount[],
  states: ReadonlyMap<string, RescanState>,
): void {
  const byId = new Map(everyone.map((a) => [a.id, a]));
  const pairs = new Map<
    string,
    { readonly id: number; readonly kind: string; agents: number }
  >();
  for (const [login, state] of states) {
    if (state.holders_more === true)
      console.log(login + ": more holders than it lists");
    for (const h of state.holders ?? []) {
      const key = String(h.id) + " " + h.kind;
      const pair = pairs.get(key) ?? { id: h.id, kind: h.kind, agents: 0 };
      pair.agents++;
      pairs.set(key, pair);
    }
  }
  const counts = new Map<string, number>();
  const sorted = [...pairs.values()].sort((a, b) =>
    a.id !== b.id ? a.id - b.id : a.kind < b.kind ? -1 : 1,
  );
  for (const p of sorted) {
    const who = byId.get(p.id);
    const type = who?.type ?? "unknown";
    console.log(
      String(p.id) +
        " " +
        (who?.name ?? "(not in the export)") +
        " " +
        type +
        " " +
        p.kind +
        " agents " +
        String(p.agents),
    );
    const count = type + " " + p.kind;
    counts.set(count, (counts.get(count) ?? 0) + 1);
  }
  console.log("holders " + String(sorted.length) + ":");
  for (const [count, n] of [...counts].sort(([a], [b]) => (a < b ? -1 : 1)))
    console.log("  " + count + ": " + String(n));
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
      holders: { type: "boolean", default: false },
    },
  });
  const base = env("GITHOST");
  const token = env("GITHOST_TOKEN");
  const everyone = await accounts(base, token);
  const logins = everyone.filter((a) => a.type === "Bot").map((a) => a.name);
  const read = values.status || values.holders;
  const states = new Map<string, RescanState>();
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
      const state = await one(base, token, login, read, values.again);
      if (state !== null && typeof state !== "number") states.set(login, state);
      if (values.holders) {
        if (typeof state === "number") {
          totals.failed++;
          console.log(login + ": failed (" + String(state) + ")");
        }
        continue;
      }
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
  if (values.holders) {
    printHolders(everyone, states);
    if (totals.failed > 0) process.exitCode = 1;
    return;
  }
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
