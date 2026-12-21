// A walk, not a test: what an agent's page says while it's in a turn, once the turn is over with its machine
// still up, and when it starts another; and what its person's list says (GET /user/agents?sort=status's run), told of a turn's
// end once it has lasted 45 s and of the next turn at once. The real Claude Code and githost's plugin run in the agent's container,
// with a stand-in for the model (tests/runner/container/stand-in.ts), and the page is read as its person reads it.
//
//   docker build -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-rest.ts                   (Linux, away.ts)
//
// It prints each change of the page's word with the calls to the model beside it: Claude Code makes one more after a
// turn is over, which mustn't read as work.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { servePort } from "../port.ts";
import { standIn } from "../runner/container/stand-in.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { keepModelSecret } from "./model-secret.ts";

const PERSON = "rhea";
const SHOP = `${PERSON}/shop`;
/** The longest a container may take to start and its agent to be in its first turn. */
const UP_SECS = 240;
/** The longest the page may take to follow a turn's end, or the next one's start. */
const FOLLOWS_SECS = 15;
/** How long a finished agent is watched: longer than Claude Code takes over its call after a turn. */
const WATCH_SECS = 45;
/** The longest its person's list may take to say a turn's end: 45 s of rest, then the home's delivery. */
const LIST_SECS = 60;

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));
const field = (v: unknown, ...path: (string | number)[]): unknown =>
  path.reduce<unknown>((o, k) => Reflect.get(Object(o), k), v);

const began = Date.now();
const clock = (at = Date.now()): string =>
  `${((at - began) / 1000).toFixed(1).padStart(6)} s`;
let failed = false;
const check = (what: string, ok: boolean): void => {
  if (!ok) failed = true;
  console.log(`${clock()}  ${ok ? "ok    " : "FAILED"} ${what}`);
};

const claudeApi = createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://claude").pathname;
  if (path === "/v1/models") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"data":[],"has_more":false}');
    return;
  }
  const before = standIn.answers.length;
  res.on("finish", () => {
    for (const a of standIn.answers.slice(before))
      console.log(
        `${clock()}    the model answered: ${("text" in a ? a.text : "command" in a ? `runs ${a.command}` : `calls ${a.tool}`).slice(0, 80)}`,
      );
  });
  void standIn.handle(req, res, path);
});
await new Promise<void>((ok) => claudeApi.listen(0, "127.0.0.1", ok));

const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, [PERSON]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: join(import.meta.dirname, "../.."),
  env: {
    ...process.env,
    ...idp.env,
    PORT: new URL(BASE).port,
    ACCEPTANCE_TOKEN: randomBytes(12).toString("hex"),
    ADMIN_CLAIM: code,
    GITHOST_AGENT_CONTAINERS: "1",
    GITHOST_AGENT_ENV: "GITHOSTD_IDLE_SECS=900",
    GITHOST_CLAUDE_API: `http://127.0.0.1:${String((claudeApi.address() as AddressInfo).port)}`,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const said: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => {
  said.push(l);
  if (l.includes("[agent-containers]")) console.error(l);
});
const ready = await new Promise<boolean>((resolve) => {
  createInterface({ input: serve.stdout }).on("line", (l) => {
    said.push(l);
    if (l.includes("ready")) resolve(true);
  });
  serve.on("exit", () => {
    resolve(false);
  });
});

let token = "";
let session = "";
async function rest(
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(BASE + "/api/v3" + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(
      `${method} ${path}: ${String(res.status)} ${text.slice(0, 400)}`,
    );
  return text === "" ? null : JSON.parse(text);
}

async function tool(name: string, args: unknown): Promise<void> {
  const res = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const answer: unknown = await res.json();
  if (
    field(answer, "error") !== undefined ||
    field(answer, "result", "isError") === true
  )
    throw new Error(`${name}: ${JSON.stringify(answer).slice(0, 400)}`);
}

/** What the agent's page says now: the word by its name. */
async function word(login: string): Promise<string> {
  const res = await fetch(`${BASE}/agents/${login}`, {
    headers: { cookie: `githost_session=${session}` },
  });
  const html = await res.text();
  if (!res.ok) throw new Error(`the page answered ${String(res.status)}`);
  return (
    /id="ah-state"[^>]*>(?:\s*<svg[\s\S]*?<\/svg>)?\s*([^<]+)/
      .exec(html)?.[1]
      ?.trim() ?? "no word"
  );
}

/** The page's word each second from now, until `met` or `secs`: how long that took, or null. */
let last = "";
async function until(
  login: string,
  secs: number,
  met: (word: string) => boolean,
): Promise<number | null> {
  const from = Date.now();
  while (Date.now() - from < secs * 1000) {
    const now = await word(login);
    if (now !== last) console.log(`${clock()}  the page says: ${now}`);
    last = now;
    if (met(now)) return (Date.now() - from) / 1000;
    await sleep(1_000);
  }
  return null;
}

/** Its run's status as its person's list says it (GET /user/agents?sort=status): in_progress in a turn, waiting between. */
async function listed(login: string): Promise<string> {
  const all = await rest("GET", "/user/agents?sort=status&per_page=100");
  const rows: readonly unknown[] = Array.isArray(all) ? all : [];
  const row = rows.find((a) => field(a, "login") === login);
  if (row === undefined)
    throw new Error(
      `${login} isn't in its person's list: ${JSON.stringify(rows.map((r) => field(r, "login")))}`,
    );
  return String(field(row, "run", "status"));
}

/** The list's status each second from `from` until `want` or `secs` after it: when, or null. */
async function listUntil(
  login: string,
  from: number,
  secs: number,
  want: string,
): Promise<number | null> {
  let said = "";
  while (Date.now() - from < secs * 1000) {
    const now = await listed(login);
    if (now !== said) console.log(`${clock()}  the list says: ${now}`);
    said = now;
    if (now === want) return (Date.now() - from) / 1000;
    await sleep(1_000);
  }
  return null;
}

const printed = (): number =>
  standIn.answers.filter((a) => "text" in a && a.text.startsWith("It printed"))
    .length;

try {
  if (!ready)
    throw new Error(
      "serve exited before ready:\n" + said.slice(-60).join("\n"),
    );
  ({ token, session } = await claimFirstAdminSession(BASE, code, PERSON));
  await keepModelSecret(rest);
  await rest("POST", "/user/repos", { name: "shop", auto_init: true });
  const login = String(
    field(
      await rest("POST", "/user/agents", {
        name: "resting",
        grant: {
          permissions: { contents: "write", issues: "write" },
          repositories: [SHOP],
        },
      }),
      "login",
    ),
  );
  await rest("POST", `/users/${encodeURIComponent(login)}/sessions`, {
    message: "RUN sleep 20",
  });
  const asked = await until(login, UP_SECS, () => standIn.answers.length > 0);
  if (asked === null) throw new Error("the agent never asked the model");
  check("in its first turn it's Working", (await word(login)) === "Working");
  if ((await until(login, 60, () => printed() > 0)) === null)
    throw new Error("its first turn never ended");
  const ended = Date.now();
  const done = await until(login, FOLLOWS_SECS, (w) => w === "Done for now");
  check(
    `its turn over, it's Done for now (after ${String(done?.toFixed(1) ?? "more than " + String(FOLLOWS_SECS))} s)`,
    done !== null,
  );
  check(
    "its person's list still says in_progress just after: a short rest isn't told",
    (await listed(login)) === "in_progress",
  );
  const calls = standIn.answers.length;
  check(
    `and stays so for ${String(WATCH_SECS)} s`,
    (await until(login, WATCH_SECS, (w) => w !== "Done for now")) === null,
  );
  console.log(
    `${clock()}  calls to the model meanwhile: ${String(standIn.answers.length - calls)}`,
  );
  const s = field(
    await rest("GET", `/users/${encodeURIComponent(login)}/sessions`),
    "sessions",
    0,
  );
  console.log(
    `${clock()}  its session: ${String(field(s, "state"))}, ${JSON.stringify(field(s, "reported_usage"))}`,
  );
  check("with its machine still up", field(s, "state") === "running");
  const rested = await listUntil(login, ended, LIST_SECS, "waiting");
  check(
    `its person's list says waiting (${String(rested?.toFixed(1) ?? "not within " + String(LIST_SECS))} s after its turn ended)`,
    rested !== null,
  );
  await tool("send", { to: login, text: "RUN sleep 20" });
  const again = await until(login, 90, (w) => w === "Working");
  check(
    `told something new, it's Working (after ${String(again?.toFixed(1) ?? "more than 90")} s)`,
    again !== null,
  );
  const busy = await listUntil(login, Date.now(), FOLLOWS_SECS, "in_progress");
  check(
    `and its person's list says in_progress (after ${String(busy?.toFixed(1) ?? "more than " + String(FOLLOWS_SECS))} s)`,
    busy !== null,
  );
  await until(login, 60, () => printed() > 1);
  const over = await until(login, FOLLOWS_SECS, (w) => w === "Done for now");
  check("and Done for now once that's over", over !== null);
} catch (e) {
  failed = true;
  console.error(e);
  console.error(said.slice(-40).join("\n"));
} finally {
  serve.kill("SIGTERM");
  claudeApi.close();
  await idp.close();
}
console.log(failed ? "\nWALK FAILED" : "\nWALK OK");
process.exit(failed ? 1 : 0);
