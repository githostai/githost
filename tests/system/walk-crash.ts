// A walk, not a test: what an agent's page says when its Claude Code crashes in the middle of a turn (githost#240).
// The real Claude Code and githost's plugin run in the agent's container, with a stand-in for the model
// (tests/runner/container/stand-in.ts). Its Claude Code is killed (SIGKILL) while a command of its turn runs, three
// times in a row, and the page is read each second as its person reads it: the first two are started again by
// themselves; the third reads Failed, with Claude Code's crash in plain words and Start it again, which a press does.
//
//   docker build -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-crash.ts
//
// With --native, the same on a person's own computer: githostd built from this checkout runs here, joined
// as the person's computer, with the `claude` on PATH in its own sandbox. It changes nothing of the
// person's but a folder under /tmp/claude (on Windows, under its temporary folder), which it removes.
//
//   cargo build -p githostd && node tests/system/walk-crash.ts --native
//
// On a Mac it runs on GitHub's machines (.github/workflows/crash.yml). githost isn't served on Windows,
// where tests/system/crash-list.ts reads what this rests on from Claude Code alone.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { servePort } from "../port.ts";
import { standIn } from "../runner/container/stand-in.ts";
import { joinComputer, writeRunnerHome } from "../runner/join.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { keepModelSecret } from "./model-secret.ts";

const NATIVE = process.argv.includes("--native");
const ROOT = join(import.meta.dirname, "../..");
/** githost-runner: GITHOSTD, or the one `cargo build -p githostd` made. */
const GITHOSTD =
  process.env["GITHOSTD"] ??
  join(
    ROOT,
    "target/debug",
    process.platform === "win32" ? "githost-runner.exe" : "githost-runner",
  );
/**
 * Where the person's computer keeps githostd's home: under /tmp/claude, which Claude Code's sandbox lets
 * a session write; on Windows, where it has no sandbox, the system's temporary folder.
 */
const HOMES =
  process.platform === "win32" ? join(tmpdir(), "claude") : "/tmp/claude";
const PERSON = "rhea";
/** A command that runs for minutes: Claude Code refuses a standalone `sleep`. */
const LONG = `RUN node -e "setTimeout(() => {}, 300000)"`;
const SHOP = `${PERSON}/shop`;
/** The longest a container may take to start and its agent to be in its first turn. */
const UP_SECS = 240;
/** The longest a crash may take to be found, and its session woken again: githostd's tick, githost's wake. */
const BACK_SECS = 90;
/** How long a press may take to bring it back: longer than the 120 s githostd gives `claude --resume`. */
const PRESS_SECS = 180;
/** What its person reads once Claude Code kept crashing (ending.ts). */
const KEPT = "Claude Code kept crashing in the middle of its turn";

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
  cwd: ROOT,
  env: {
    ...process.env,
    ...idp.env,
    PORT: new URL(BASE).port,
    ACCEPTANCE_TOKEN: randomBytes(12).toString("hex"),
    ADMIN_CLAIM: code,
    ...(NATIVE
      ? {}
      : {
          GITHOST_AGENT_CONTAINERS: "1",
          GITHOST_AGENT_ENV: "GITHOSTD_IDLE_SECS=900",
        }),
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

/** The agent's container: there's one in this walk. */
function container(): string {
  const ids = execFileSync(
    "docker",
    ["ps", "-q", "--filter", "name=githost-ac-"],
    {
      encoding: "utf8",
    },
  )
    .split("\n")
    .filter((id) => id !== "");
  if (ids.length !== 1)
    throw new Error(
      `expected one agent container, found ${String(ids.length)}`,
    );
  return ids[0] ?? "";
}

/** The ids of the agent containers running now, one a line; empty when none is. */
const containerIds = (): string =>
  execFileSync("docker", ["ps", "-q", "--filter", "name=githost-ac-"], {
    encoding: "utf8",
  }).trim();

/** The person's computer, with --native: githostd's home, and the environment its `claude` has. */
let home = "";
let runner: ChildProcess | undefined;
let nativeEnv: NodeJS.ProcessEnv = process.env;

/**
 * Join this computer as the person's, as they would with a code (tests/runner/join.ts), and run githostd
 * on it. Nobody's Claude login is used: Claude Code talks to the stand-in, with a made-up token.
 */
async function joinThisComputer(): Promise<void> {
  mkdirSync(HOMES, { recursive: true });
  home = mkdtempSync(join(HOMES, "wc-"));
  const config = join(home, "claude");
  mkdirSync(config, { recursive: true });
  writeFileSync(
    join(config, ".claude.json"),
    JSON.stringify({ numStartups: 1, hasCompletedOnboarding: true }),
  );
  nativeEnv = {
    ...process.env,
    CLAUDE_CONFIG_DIR: config,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${String((claudeApi.address() as AddressInfo).port)}`,
    CLAUDE_CODE_OAUTH_TOKEN: "made-up",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
  };
  const joined = await joinComputer(BASE, {
    session,
    name: "walk",
    capacity: 4,
  });
  writeRunnerHome(home, {
    host: BASE,
    token: joined.token,
    account: joined.account,
    capacity: 4,
  });
  execFileSync(GITHOSTD, ["trust", "--home", home], {
    env: nativeEnv,
    stdio: "inherit",
  });
  const path = join(home, "config.json");
  writeFileSync(
    path,
    JSON.stringify({
      ...(JSON.parse(readFileSync(path, "utf8")) as object),
      min_free_bytes: 0,
      tick_secs: 2,
      report_secs: 5,
      idle_sleep_secs: 900,
      plugin_dir: join(ROOT, "plugins/githost"),
      pass_env: [
        "ANTHROPIC_BASE_URL",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
        "DISABLE_AUTOUPDATER",
      ],
    }),
  );
  const log = openSync(join(home, "githostd.log"), "w");
  runner = spawn(GITHOSTD, ["--home", home], {
    env: nativeEnv,
    stdio: ["ignore", log, log],
  });
  closeSync(log);
}

/** Claude Code's own list of its sessions, where the agent's runs. */
function agents(all = false): string {
  const args = ["agents", "--json", ...(all ? ["--all"] : [])];
  return NATIVE
    ? execFileSync("claude", args, { env: nativeEnv, encoding: "utf8" })
    : execFileSync("docker", ["exec", container(), "claude", ...args], {
        encoding: "utf8",
      });
}

/**
 * Kill the session's Claude Code, as a crash would: the process Claude Code's own list names for
 * it, and nothing else. The daemon and its spare processes stay, as they would when one session
 * crashes; killing them too left a later resume waiting on a spare that was gone.
 */
function crash(): string[] {
  const rows = JSON.parse(agents()) as { pid?: number }[];
  const pids = rows
    .map((r) => r.pid)
    .filter((p): p is number => p !== undefined);
  if (pids.length === 0)
    throw new Error("no Claude Code session to kill: " + JSON.stringify(rows));
  if (NATIVE) for (const p of pids) process.kill(p, "SIGKILL");
  else
    execFileSync("docker", [
      "exec",
      "-u",
      "0",
      container(),
      "kill",
      "-9",
      ...pids.map(String),
    ]);
  return pids.map(String);
}

/** What the computer holds, for a walk that failed: Claude Code's list, githostd's record and its log. */
function lookHere(): void {
  try {
    console.error("## claude agents\n" + agents(true));
    for (const f of ["records.jsonl", "githostd.log"]) {
      const at = join(home, f);
      if (existsSync(at))
        console.error(
          `## ${f}\n` +
            readFileSync(at, "utf8").split("\n").slice(-60).join("\n"),
        );
    }
  } catch (d) {
    console.error("nothing to look at:", d);
  }
}

/** What the container holds, for a walk that failed: its processes, Claude Code's list, githostd's record. */
function look(): void {
  try {
    const id = container();
    const run = (...a: string[]): string =>
      execFileSync("docker", ["exec", id, ...a], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    console.error("## processes\n" + run("ps", "-eo", "pid,etime,args"));
    console.error(
      "## claude agents\n" + run("claude", "agents", "--json", "--all"),
    );
    console.error(
      "## githostd's record\n" +
        run("sh", "-c", "tail -n 60 ~/.githostd/records.jsonl"),
    );
    // The newest conversation's last records, by kind: whether the wake's words reached it, and what it did.
    console.error(
      "## its conversation, last records\n" +
        run(
          "sh",
          "-c",
          `f=$(ls -t ~/.claude/projects/*/*.jsonl | head -1); echo "$f"; tail -n 12 "$f" | node -e 'for (const l of require("node:fs").readFileSync(0, "utf8").split("\\n")) { if (l === "") continue; const r = JSON.parse(l); const c = r.message?.content; console.log(r.type, r.subtype ?? "", r.message?.stop_reason ?? "", String(JSON.stringify(typeof c === "string" ? c : c?.map((b) => b.type + ":" + (b.text ?? b.name ?? "").slice(0, 80)))).slice(0, 300)); }'`,
        ),
    );
  } catch (d) {
    console.error("no container to look at:", d);
  }
}

/** A command of its turn is running: the model asked for it, and what it printed hasn't come back. */
const commands = (): number =>
  standIn.answers.filter((a) => "command" in a).length;

async function page(login: string): Promise<string> {
  const res = await fetch(`${BASE}/agents/${login}`, {
    headers: { cookie: `githost_session=${session}` },
  });
  return await res.text();
}

try {
  if (!ready)
    throw new Error(
      "serve exited before ready:\n" + said.slice(-60).join("\n"),
    );
  ({ token, session } = await claimFirstAdminSession(BASE, code, PERSON));
  await keepModelSecret(rest);
  if (NATIVE) await joinThisComputer();
  await rest("POST", "/user/repos", { name: "shop", auto_init: true });
  const login = String(
    field(
      await rest("POST", "/user/agents", {
        name: "crashing",
        grant: {
          permissions: { contents: "write", issues: "write" },
          repositories: [SHOP],
        },
      }),
      "login",
    ),
  );
  await rest("POST", `/users/${encodeURIComponent(login)}/sessions`, {
    message: LONG,
  });
  /**
   * Until its turn runs a command, or `secs` pass. A turn the budget hook answered before githost had said what the
   * agent may spend (just after a cold start) never reaches the model: told again, as a person would.
   */
  const runs = async (before: number, secs: number): Promise<boolean> => {
    const from = Date.now();
    let told = Date.now();
    let calls = standIn.answers.length;
    let quietSince = Date.now();
    while (Date.now() - from < secs * 1000) {
      if ((await until(login, 5, () => commands() > before)) !== null)
        return true;
      if (standIn.answers.length !== calls) {
        calls = standIn.answers.length;
        quietSince = Date.now();
      }
      if (Date.now() - told > 45_000 && Date.now() - quietSince > 30_000) {
        console.log(
          `${clock()}  no command, and no call to the model for 30 s: told again`,
        );
        await tool("send", { to: login, text: LONG });
        told = Date.now();
      }
    }
    return false;
  };
  for (let round = 1; round <= 3; round++) {
    const before = commands();
    if (!(await runs(before, round === 1 ? UP_SECS : BACK_SECS + 60)))
      throw new Error(`round ${String(round)}: its turn never ran a command`);
    await sleep(3_000);
    check(
      `round ${String(round)}: in its turn, running a command, it's Working`,
      (await word(login)) === "Working",
    );
    const killed = crash();
    console.log(`${clock()}  killed Claude Code (${killed.join(", ")})`);
    const calls = standIn.answers.length;
    if (round < 3) {
      // Woken by itself to carry on: the model is asked again, and the wake's words say Claude Code crashed.
      const back = await until(
        login,
        BACK_SECS,
        () => standIn.answers.length > calls,
      );
      check(
        `round ${String(round)}: started again by itself (after ${String(back?.toFixed(1) ?? "more than " + String(BACK_SECS))} s)`,
        back !== null,
      );
      if (round === 1) {
        const answered = await until(login, 60, (w) => w === "Done for now");
        check("its wake's turn over, it's Done for now", answered !== null);
      }
      // Each round's crash comes in a turn it's given: the next long command.
      await tool("send", { to: login, text: LONG });
    } else {
      const failed = await until(login, BACK_SECS, (w) => w === "Failed");
      check(
        `round 3: it reads Failed (after ${String(failed?.toFixed(1) ?? "more than " + String(BACK_SECS))} s)`,
        failed !== null,
      );
      // A minute: Claude Code restarts a session whose process died by itself, within seconds, and
      // githost's Failed has to hold against that until someone starts it again.
      await sleep(60_000);
      check(
        `and isn't started again by itself (${String(standIn.answers.length - calls)} calls to the model since)`,
        standIn.answers.length === calls,
      );
      check(
        "and a minute later it still reads Failed",
        (await word(login)) === "Failed",
      );
      const html = await page(login);
      check(`its page says "${KEPT}"`, html.includes(KEPT));
      check("with Start it again", />\s*Start it again\s*</.test(html));
      check(
        "and opening the page doesn't wake it",
        !/<form[^>]*data-wake-on-open/.test(html),
      );
      const s = field(
        await rest("GET", `/users/${encodeURIComponent(login)}/sessions`),
        "sessions",
        0,
      );
      console.log(
        `${clock()}  its session: ${String(field(s, "state"))}, ending ${JSON.stringify(field(s, "ending"))}`,
      );
      check(
        "its session is asleep, its conversation kept",
        field(s, "state") === "asleep",
      );
      check(
        "REST says harness-failed",
        field(s, "ending", "cause") === "harness-failed",
      );
      // The press: the header's form, as a browser posts it.
      const form = new URLSearchParams({
        session: String(field(s, "id")),
        action: "wake",
      });
      // As a person usually would: once its container has gone, when it goes within a minute (it does when nothing else runs).
      if (!NATIVE) {
        for (let i = 0; i < 150 && containerIds() !== ""; i++) await sleep(400);
        console.log(
          `${clock()}  its container ${containerIds() === "" ? "has gone" : "is still up, idle"} before the press`,
        );
      }
      // Where the page's own form posts, so the walk presses what a person would.
      const action =
        /<form[^>]*action="([^"]+)"[^>]*>(?:(?!<\/form>)[\s\S])*?value="wake"/.exec(
          html,
        )?.[1];
      check(
        `the button's form posts to ${String(action)}`,
        action !== undefined,
      );
      const res = await fetch(
        `${BASE}${(action ?? "").replaceAll("&amp;", "&")}`,
        {
          method: "POST",
          redirect: "manual",
          headers: {
            cookie: `githost_session=${session}`,
            Origin: BASE,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: form.toString(),
        },
      );
      // A refusal comes back as a 303 too, to the page with `failed`.
      const back = res.headers.get("location") ?? "";
      check(
        `Start it again is taken (${String(res.status)} to ${back})`,
        res.status === 303 && !back.includes("failed="),
      );
      const again = await until(
        login,
        PRESS_SECS,
        () => standIn.answers.length > calls,
      );
      check(
        `pressed, it starts again (after ${String(again?.toFixed(1) ?? "more than " + String(PRESS_SECS))} s)`,
        again !== null,
      );
      const working = await until(
        login,
        30,
        (w) => w === "Working" || w === "Done for now",
      );
      check("and its page no longer says Failed", working !== null);
    }
  }
  // Its person stops it in the middle of a turn with Claude Code's own `claude stop`: not a crash.
  const before = commands();
  await tool("send", { to: login, text: LONG });
  if (!(await runs(before, BACK_SECS + 60)))
    throw new Error("the stop's turn never ran a command");
  await sleep(3_000);
  const listed = JSON.parse(agents()) as { id?: string; status?: string }[];
  console.log(
    `${clock()}  claude agents before the stop: ${JSON.stringify(listed)}`,
  );
  const id = listed.find((r) => r.id !== undefined)?.id ?? "";
  if (NATIVE) execFileSync("claude", ["stop", id], { env: nativeEnv });
  else execFileSync("docker", ["exec", container(), "claude", "stop", id]);
  console.log(`${clock()}  claude agents after: ${agents(true)}`);
  const asleep = await until(login, 60, (w) => w !== "Working");
  const stoppedS = field(
    await rest("GET", `/users/${encodeURIComponent(login)}/sessions`),
    "sessions",
    0,
  );
  console.log(
    `${clock()}  stopped by its person: ${String(await word(login))}, ending ${JSON.stringify(field(stoppedS, "ending"))}`,
  );
  check(
    `stopped by its person, it stops working (${String(asleep)})`,
    asleep !== null,
  );
  check(
    "and isn't taken for a crash",
    field(stoppedS, "ending", "cause") !== "harness-failed",
  );
} catch (e) {
  failed = true;
  console.error(e);
  console.error(said.slice(-40).join("\n"));
} finally {
  if (failed) {
    if (NATIVE) lookHere();
    else look();
  }
  if (NATIVE) {
    // githostd first: `leave` refuses while it runs. Then the sessions it leaves, and the folder.
    const r = runner;
    if (r !== undefined && r.exitCode === null) {
      const gone = new Promise((ok) => r.once("exit", ok));
      r.kill("SIGTERM");
      await gone;
    }
    try {
      execFileSync(GITHOSTD, ["leave", "--without-saving", "--home", home], {
        env: nativeEnv,
        stdio: "inherit",
      });
    } catch (e) {
      console.error("githostd leave:", e);
    }
    rmSync(home, { recursive: true, force: true });
  }
  serve.kill("SIGTERM");
  claudeApi.close();
  await idp.close();
}
console.log(failed ? "\nWALK FAILED" : "\nWALK OK");
process.exit(failed ? 1 : 0);
