// A walk, not a test: an agent whose session can't reach githost's MCP server when it starts (githost#470).
// Runners are told MCP is at a port where nothing listens yet, so the session's githost server is refused, as
// on a start where it wasn't reachable. githost should say the agent isn't getting what's sent to it; once
// the port carries to mcp, the agent is given half a minute to come back by itself (said, not required:
// Claude Code doesn't retry a first connect that failed for good), then its person presses Restart… beside
// the line, and the renewed session should reach githost, go on with what it was asked, and the mark go. The real Claude Code and githost's plugin run in the agent's container, with a stand-in for
// the model (tests/runner/container/stand-in.ts).
//
//   docker build -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-unreached.ts              (Linux, away.ts)
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, request } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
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
/** The longest an agent that was cut off may take, once githost is reachable, to hear what it was sent. */
const HEARS_SECS = 480;
/** The longest an agent may take, once githost is reachable, to reach it and go on. */
const BACK_SECS = 120;
/**
 * How long the way stays shut once githost has marked the agent: well past Claude Code's own retries of a
 * first connect (three, over a few seconds), so what's walked is a connect that failed for good.
 */
const SHUT_SECS = 60;
/**
 * GITHOST_WALK_OPEN_AFTER=<seconds>: open the way that long after the agent is woken, whatever githost
 * says meanwhile, and walk a start that should never be marked: one where the runner waits for mcp
 * before it starts Claude Code.
 */
const OPEN_AFTER = Number(process.env.GITHOST_WALK_OPEN_AFTER ?? "");
/**
 * GITHOST_WALK_SHUT_FOR=<seconds>: open the way from the start, shut it for that long while the agent is up
 * and idle, with a message sent to it meanwhile, then open it again: does the agent hear the message?
 * GITHOST_WALK_SHUT_AS=<status> has the way answer with that status while it's shut, as a deploy or a proxy
 * may; otherwise it's refused.
 */
const SHUT_FOR = Number(process.env.GITHOST_WALK_SHUT_FOR ?? "");
const SHUT_AS = Number(process.env.GITHOST_WALK_SHUT_AS ?? "");
/**
 * GITHOST_WALK_SAY=after: the message is sent a while after the way opens, as when only the agent's own
 * network was away: the agent must hear it whether it slept meanwhile or not.
 */
const SAY_AFTER = process.env.GITHOST_WALK_SAY === "after";
/**
 * GITHOST_WALK_GOAL=1: the agent has a goal, and the way is shut in the middle of its turn, so the turn ends
 * short of the goal while githost can't be asked about it (githost#777). Once the way is open, is it asked to
 * go on, once, with nobody sending it anything?
 */
const WITH_GOAL = process.env.GITHOST_WALK_GOAL === "1";
/** How long, once the way is open, it's given to come back by itself before its person restarts it. */
const BY_ITSELF_SECS = 30;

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
/** A free port, where nothing listens until the walk opens the way to mcp. */
const relayPort = await new Promise<number>((ok) => {
  const s = createTcpServer().listen(0, "127.0.0.1", () => {
    const p = (s.address() as AddressInfo).port;
    s.close(() => ok(p));
  });
});
const RELAY = `http://127.0.0.1:${String(relayPort)}`;
/** Opens the way: each request carried to this serve, with its Host, as mcp checks it. */
let turnedAway: number | undefined;
let refused = 0;
const relay = createServer((req, res) => {
  if (turnedAway !== undefined) {
    refused++;
    req.resume();
    res.writeHead(turnedAway, { "content-type": "text/plain" });
    res.end("shut by the walk");
    return;
  }
  const up = request(
    BASE + (req.url ?? "/"),
    {
      method: req.method,
      headers: { ...req.headers, host: new URL(BASE).host },
    },
    (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    },
  );
  up.on("error", () => res.destroy());
  req.pipe(up);
});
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
    GITHOST_RUNNER_MCP_ORIGIN: RELAY,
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

/** A page as its person reads it. */
async function html(path: string): Promise<string> {
  const res = await fetch(BASE + path, {
    headers: { cookie: `githost_session=${session}` },
  });
  if (!res.ok) throw new Error(`${path} answered ${String(res.status)}`);
  return await res.text();
}

/** An attribute's value as Astro writes it. */
const decode = (v: string): string =>
  v
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

let last = "";
const printed = (): number =>
  standIn.answers.filter((a) => "text" in a && a.text.startsWith("It printed"))
    .length;

/** The agent's session as REST has it. */
async function sessionOf(login: string): Promise<unknown> {
  return field(
    await rest("GET", `/users/${encodeURIComponent(login)}/sessions`),
    "sessions",
    0,
  );
}

/** Each second, from now until `met` or `secs`, the page's word and the session's mark: how long, or null. */
async function watch(
  login: string,
  secs: number,
  met: (s: unknown) => boolean,
): Promise<number | null> {
  const from = Date.now();
  let mark: unknown = undefined;
  let state: unknown = undefined;
  while (Date.now() - from < secs * 1000) {
    const now = await word(login);
    if (now !== last) console.log(`${clock()}  the page says: ${now}`);
    last = now;
    const s = await sessionOf(login);
    const m = field(s, "unheard_since") ?? null;
    const st = field(s, "state");
    if (st !== state) console.log(`${clock()}  its session: ${String(st)}`);
    state = st;
    if (m !== mark)
      console.log(`${clock()}  unheard_since: ${JSON.stringify(m)}`);
    mark = m;
    if (met(s)) return (Date.now() - from) / 1000;
    await sleep(1_000);
  }
  return null;
}
/**
 * On a failure, what the agent's container says of githost's server: Claude Code's MCP log for it, and
 * the plugin's lines in the transcript. Tokens are cut out before anything is printed.
 */
function inside(): void {
  const script = [
    'for f in $(find /home /root -path "*mcp-logs-githost*" -type f 2>/dev/null); do echo "== $f"; tail -c 8000 "$f"; echo; done',
    `for f in $(find /home /root -path "*/projects/*" -name "*.jsonl" 2>/dev/null); do echo "== $f"; grep -oE 'githost[^"]{0,60}(unreachable|answers again|said what|read the session)[^"]{0,200}' "$f" | head -20; done`,
  ].join("; ");
  try {
    const names = execFileSync(
      "docker",
      ["ps", "-a", "--filter", "name=githost-ac-", "--format", "{{.Names}}"],
      { encoding: "utf8" },
    )
      .split("\n")
      .filter((n) => n !== "");
    for (const name of names) {
      const out = execFileSync(
        "docker",
        ["exec", "-u", "0", name, "sh", "-c", script],
        { encoding: "utf8", maxBuffer: 1 << 24 },
      );
      console.log(`---- inside ${name}`);
      console.log(
        out.replace(
          /(bearer|token|authorization)(["':= ]+)[A-Za-z0-9._~+/=-]{12,}/gi,
          "$1$2[redacted]",
        ),
      );
    }
  } catch (e) {
    console.log(`couldn't look inside the container: ${String(e)}`);
  }
}

const unheard = (s: unknown): boolean =>
  typeof field(s, "unheard_since") === "string";

/** The way opens partway through the runner's wait for mcp: the agent should start, reach githost and work. */
async function walkOpened(login: string): Promise<void> {
  await sleep(OPEN_AFTER * 1000);
  await new Promise<void>((ok) => relay.listen(relayPort, "127.0.0.1", ok));
  console.log(`${clock()}  the way to mcp is open`);
  let marked = false;
  const ran = await watch(login, BACK_SECS, (s) => {
    if (unheard(s)) marked = true;
    return printed() > 0;
  });
  check(
    `it reaches githost and runs what it was asked (after ${String(ran?.toFixed(1) ?? "more than " + String(BACK_SECS))} s)`,
    ran !== null,
  );
  check("and githost never said it wasn't getting through", !marked);
}

/** Shuts the way, as SHUT_AS says. */
async function shut(): Promise<void> {
  if (SHUT_AS > 0) turnedAway = SHUT_AS;
  else {
    const closed = new Promise<void>((ok) => relay.close(() => ok()));
    relay.closeAllConnections();
    await closed;
  }
  console.log(
    `${clock()}  the way to mcp is shut (${SHUT_AS > 0 ? `answers ${String(SHUT_AS)}` : "refused"}) for ${String(SHUT_FOR)} s`,
  );
}
async function open(): Promise<void> {
  if (SHUT_AS > 0) {
    turnedAway = undefined;
    console.log(`${clock()}  turned away meanwhile: ${String(refused)} calls`);
  } else
    await new Promise<void>((ok) => relay.listen(relayPort, "127.0.0.1", ok));
  console.log(`${clock()}  the way to mcp is open`);
}

/** The way shuts in the middle of its turn: whether it's asked, once, to go on toward its goal. */
async function walkGoal(login: string): Promise<void> {
  const nudges = (): number =>
    standIn.answers.filter(
      (a) =>
        a.said.includes("you stopped with your goal not yet called done") &&
        // Claude Code asks what state the session is in after each turn, quoting what was last said.
        !("text" in a && a.text.startsWith('{"state"')),
    ).length;
  const began = await watch(login, UP_SECS, () =>
    standIn.answers.some((a) => "command" in a),
  );
  check("it reaches githost and begins what it was asked", began !== null);
  await shut();
  const from = Date.now();
  const ended = await watch(login, 60, () => printed() > 0);
  check("its turn ends while the way is shut", ended !== null);
  await watch(login, SHUT_FOR - (Date.now() - from) / 1000, () => false);
  check("nobody asked it to go on while shut", nudges() === 0);
  await open();
  const asked = await watch(login, HEARS_SECS, () => nudges() > 0);
  check(
    `it's asked to go on toward its goal (after ${String(asked?.toFixed(1) ?? "more than " + String(HEARS_SECS))} s)`,
    asked !== null,
  );
  await watch(login, 120, () => false);
  check(
    `and only once (${String(nudges())} in the two minutes after)`,
    nudges() === 1,
  );
}

/** The way is shut while the agent is up and idle, then opens: whether it hears what was sent meanwhile. */
async function walkCut(login: string): Promise<void> {
  const ran = await watch(login, UP_SECS, () => printed() > 0);
  check("it reaches githost and runs what it was asked", ran !== null);
  await sleep(10_000);
  await shut();
  const before = printed();
  await watch(login, SHUT_FOR / 2, () => false);
  const say = async (): Promise<void> => {
    await rest("POST", `/users/${encodeURIComponent(login)}/messages`, {
      text: "RUN echo heard-after-the-cut",
    });
    console.log(`${clock()}  a message is sent to it`);
  };
  if (!SAY_AFTER) await say();
  await watch(login, SHUT_FOR / 2, () => false);
  check("nothing it was sent got through while shut", printed() === before);
  await open();
  if (SAY_AFTER) {
    await watch(login, 100, () => false);
    await say();
  }
  const heard = await watch(login, HEARS_SECS, () => printed() > before);
  check(
    `it hears the message and acts on it (after ${String(heard?.toFixed(1) ?? "more than " + String(HEARS_SECS))} s)`,
    heard !== null,
  );
  if (!failed) inside();
}

/** The way stays shut until githost has marked the agent, and 60 s after: whether it recovers once it opens. */
async function walkMarked(login: string): Promise<void> {
  const marked = await watch(login, UP_SECS, unheard);
  check(
    `githost says it isn't getting what's sent to it (after ${String(marked?.toFixed(1) ?? "more than " + String(UP_SECS))} s)`,
    marked !== null,
  );
  console.log(
    `${clock()}  calls to the model so far: ${String(standIn.answers.length)}, commands run: ${String(printed())}`,
  );
  check(
    `and still says so ${String(SHUT_SECS)} s later, with nothing run`,
    (await watch(login, SHUT_SECS, (s) => !unheard(s) || printed() > 0)) ===
      null,
  );
  await new Promise<void>((ok) => relay.listen(relayPort, "127.0.0.1", ok));
  console.log(`${clock()}  the way to mcp is open`);
  // By itself, as far as Claude Code's own reconnects go: said, not required (githost#470).
  const back = await watch(
    login,
    BY_ITSELF_SECS,
    (s) => !unheard(s) && printed() > 0,
  );
  console.log(
    `${clock()}  ${back !== null ? `it came back by itself after ${back.toFixed(1)} s` : `it didn't come back by itself in ${String(BY_ITSELF_SECS)} s`}`,
  );
  if (back === null) {
    // What its person does: Restart… beside the line, then the question it opens, as a browser posts it.
    const page = await html(`/agents/${login}`);
    check("its page offers Restart…", />\s*Restart…\s*</.test(page));
    const link = /<a\b[^>]*href="([^"]*)"[^>]*>\s*Restart…/.exec(page)?.[1];
    const asked =
      link === undefined ? "" : await html(decode(link).replace(/#.*$/, ""));
    const form =
      /<form[^>]*>(?:(?!<\/form>)[\s\S])*?value="renew"[\s\S]*?<\/form>/.exec(
        asked,
      )?.[0] ?? "";
    check("Restart… asks whether to renew it", form !== "");
    const posted = new URLSearchParams();
    for (const m of form.matchAll(/<input\b[^>]*>/g)) {
      const name = /\bname="([^"]*)"/.exec(m[0])?.[1];
      if (name === undefined) continue;
      if (/\btype="(?:checkbox|radio)"/.test(m[0]) && !/\bchecked\b/.test(m[0]))
        continue;
      posted.set(name, decode(/\bvalue="([^"]*)"/.exec(m[0])?.[1] ?? ""));
    }
    for (const m of form.matchAll(
      /<select\b[^>]*name="([^"]*)"[^>]*>([\s\S]*?)<\/select>/g,
    ))
      posted.set(
        m[1] ?? "",
        decode(
          /<option\b[^>]*value="([^"]*)"[^>]*selected/.exec(m[2] ?? "")?.[1] ??
            "",
        ),
      );
    posted.set("action", "renew");
    posted.set("message", "RUN sleep 20");
    const before = printed();
    const old = String(field(await sessionOf(login), "id"));
    const to = decode(/<form\b[^>]*action="([^"]*)"/.exec(form)?.[1] ?? "");
    const res = await fetch(BASE + to, {
      method: "POST",
      redirect: "manual",
      headers: {
        cookie: `githost_session=${session}`,
        Origin: BASE,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: posted.toString(),
    });
    check(`renewing it is taken (${String(res.status)})`, res.status === 303);
    const restarted = await watch(
      login,
      BACK_SECS,
      (s) =>
        String(field(s, "id")) !== old && !unheard(s) && printed() > before,
    );
    check(
      `restarted, it reaches githost, runs what it was asked, and the mark is gone (after ${String(restarted?.toFixed(1) ?? "more than " + String(BACK_SECS))} s)`,
      restarted !== null,
    );
    check(
      "and its page no longer offers Restart…",
      !/>\s*Restart…\s*</.test(await html(`/agents/${login}`)),
    );
  }
  console.log(
    `${clock()}  its session: ${JSON.stringify(await sessionOf(login)).slice(0, 400)}`,
  );
}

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
        name: "unreached",
        grant: {
          permissions: { contents: "write", issues: "write" },
          repositories: [SHOP],
        },
      }),
      "login",
    ),
  );
  if (SHUT_FOR > 0)
    await new Promise<void>((ok) => relay.listen(relayPort, "127.0.0.1", ok));
  console.log(
    `${clock()}  runners are told MCP is at ${RELAY}, ${SHUT_FOR > 0 ? "which carries to it" : "where nothing listens"}`,
  );
  await rest("POST", `/users/${encodeURIComponent(login)}/sessions`, {
    message: "RUN sleep 20",
    ...(WITH_GOAL ? { goal: { text: "Label every shelf" } } : {}),
  });
  await (SHUT_FOR > 0
    ? WITH_GOAL
      ? walkGoal(login)
      : walkCut(login)
    : OPEN_AFTER > 0
      ? walkOpened(login)
      : walkMarked(login));
} catch (e) {
  failed = true;
  console.error(e);
  console.error(said.slice(-40).join("\n"));
} finally {
  if (failed) inside();
  serve.kill("SIGTERM");
  claudeApi.close();
  relay.close();
  await idp.close();
}
console.log(failed ? "\nWALK FAILED" : "\nWALK OK");
process.exit(failed ? 1 : 0);
