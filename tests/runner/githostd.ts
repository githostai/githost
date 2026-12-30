#!/usr/bin/env node
// githostd against a served githost: the local runner end to end, through the public API only.
//   node tests/runner/githostd.ts --serve    (serves its own host on a free port)
//   … --serve --rows                         (and prints the rows joining, connecting, a drop and a start cost)
//   … --serve --lost                         (and a computer gone past the grace with an agent on it, and back)
//
// The host is serve:system, claimed by ada, who makes the person and hands them a sign-in link.
// The person isn't an administrator: everything below is what an owner may do. A person makes an agent and a repository, registers this machine as a runner with
// `githostd register`, and starts the agent (the start act). The session is a fake `claude`
// (crates/githostd/tests/fake-claude.ts, as Claude Code's docs describe it): it clones and pushes
// through githostd's credential helper with the agent's session token, calls githost's /mcp with
// the headers githostd's headersHelper gives it, leaves a file uncommitted and a process running,
// and goes idle. Then: githost sees it asleep and its transcript; the person wakes it (the act),
// then mentions the agent and githost wakes it on its own; the person stops it, and the agent's
// unpushed work is on ended/<agent>/<time> in its repository, the leftover process is gone, and
// the transcript is closed. Exit 0 iff every check passes.
import {
  execFileSync,
  spawn,
  spawnSync,
  type ChildProcess,
} from "node:child_process";
import {
  appendFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { request } from "node:http";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { servePort } from "../port.ts";
import { readRows, traceNow, wholeRows, wholeShares } from "../system/rows.ts";
import { alarmsQuiet } from "../system/subrequests.ts";
import { joinComputer, makeCode, writeRunnerHome } from "./join.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const fake = join(root, "crates", "githostd", "tests", "fake-claude.ts");
// What each use costs in rows, printed (`measured`): the serve counts them, and the walk is 20 minutes longer.
const ROWS = process.argv.includes("--rows");
// A computer away past the grace with an agent running, and back: what its person hears (githost#229).
const LOST = process.argv.includes("--lost");
const PORT = await servePort();
const BASE = `http://127.0.0.1:${PORT}`;
const R = `gd${Date.now().toString(36)}`;
const OWNER = `owner-${R}`;
const CLAIM = randomBytes(24).toString("hex");
const idp = await claimIdp(BASE, ["ada", OWNER]);
const tmp = mkdtempSync(join(tmpdir(), "githostd-served-"));
// githostd's home: short, for its socket path (the test uses the TCP helper anyway).
const shortBase = (() => {
  try {
    mkdirSync("/tmp/claude", { recursive: true });
    return "/tmp/claude";
  } catch {
    return tmp;
  }
})();
const home = mkdtempSync(join(shortBase, "gd-"));

let failed = 0;
const children: ChildProcess[] = [];

/** A person's terminal on a computer joining with `home`: not under Claude Code, with the stand-ins. */
function joinEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${join(tmp, "stand-ins")}:${process.env.PATH ?? ""}`,
    // The sandbox check looks only at these stand-ins, never at the machine's own bubblewrap.
    GITHOSTD_BWRAP_PATH: join(tmp, "stand-ins"),
    CLAUDE_CONFIG_DIR: join(home, "claude"),
  };
  delete env["CLAUDECODE"];
  return env;
}

async function check(name: string, f: () => Promise<void>): Promise<void> {
  const t = Date.now();
  try {
    await f();
    console.log(`ok   ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function must(cond: boolean, what: string): void {
  if (!cond) throw new Error(what);
}

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

interface Answer<T> {
  status: number;
  json: T;
  headers: Headers;
  text: string;
}

async function call<T>(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<Answer<T>> {
  const init: RequestInit = {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  const r = await fetch(`${BASE}${path}`, init);
  const text = await r.text();
  let json = {} as T;
  try {
    json = JSON.parse(text) as T;
  } catch {
    // ndjson or empty: the text is kept.
  }
  return { status: r.status, json, headers: r.headers, text };
}

async function ok<T>(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<T> {
  const r = await call<T>(method, path, token, body);
  must(
    r.status >= 200 && r.status < 300,
    `${method} ${path} → ${r.status}: ${r.text.slice(0, 300)}`,
  );
  return r.json;
}

async function until<T>(
  what: string,
  secs: number,
  f: () => Promise<T | undefined>,
): Promise<T> {
  // `undefined` is "not yet" and is asked again; anything `f` throws (a refused request, a 5xx, a
  // dropped connection) fails at once with its own message rather than as a timeout.
  const deadline = Date.now() + secs * 1000;
  while (Date.now() < deadline) {
    const v = await f();
    if (v !== undefined) return v;
    await sleep(500);
  }
  throw new Error(`timed out after ${secs} s waiting for ${what}`);
}

function git(cwd: string, ...args: string[]): string {
  // stderr is kept on the error (a refusal is expected in places), not printed.
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

async function serve(): Promise<ChildProcess> {
  const log = createWriteStream(join(tmp, "serve.log"));
  const child = spawn("pnpm", ["serve:system"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(PORT),
      ACCEPTANCE_TOKEN: randomBytes(16).toString("hex"),
      ADMIN_CLAIM: CLAIM,
      ...(ROWS ? { GITHOST_COUNT_SUBREQUESTS: "1" } : {}),
      ...idp.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.stderr.pipe(log);
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("no ready line")), 900_000);
    createInterface({ input: child.stdout }).on("line", (l) => {
      log.write(l + "\n");
      if (l.includes("ready")) {
        clearTimeout(t);
        resolve();
      }
    });
    child.on("exit", (c) =>
      reject(
        new Error(`serve exited ${String(c)}; see ${join(tmp, "serve.log")}`),
      ),
    );
  });
  return child;
}

/**
 * `f`, and with `--rows` what it cost: the rows every object read and wrote in it, its alarms among
 * them, until the serve went quiet after it. Each use that wrote is named.
 */
async function measured<T>(name: string, f: () => Promise<T>): Promise<T> {
  if (!ROWS) return f();
  await alarmsQuiet(BASE);
  const from = await traceNow(BASE);
  const v = await f();
  const quiet = await alarmsQuiet(BASE);
  const uses = await readRows(BASE, from);
  const all = wholeRows(uses);
  console.log(
    `rows ${name}: ${String(all.written)} written, ${String(all.read)} read${quiet ? "" : " (alarms still running)"}`,
  );
  for (const s of wholeShares(uses))
    if (s.written > 0)
      console.log(
        `     ${String(s.written)} W ${String(s.read)} R ${s.key} (${String(s.runs)} run(s))`,
      );
  return v;
}

/** Whether any process is left in the group `pid` leads. */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stop a detached child and everything in its process group, with time to clean up. The group,
 * not the child: pnpm can exit while the workerd it started is still running, so this waits for
 * the whole group to go, and kills what's left after 20 s.
 */
async function stopGroup(c: ChildProcess): Promise<void> {
  const pid = c.pid;
  if (pid === undefined || !groupAlive(pid)) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    // Gone between the check and the signal.
  }
  for (let i = 0; i < 40 && groupAlive(pid); i++) await sleep(500);
  if (groupAlive(pid)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Gone.
    }
  }
}

/**
 * The fake's sessions and what they left running lead groups of their own (as Claude Code's
 * daemon's do, outliving githostd), so stopping githostd leaves them: the fake kills each.
 */
function reapFakes(): void {
  spawnSync(process.execPath, [fake, "reap"], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: join(home, "claude") },
    stdio: "ignore",
    timeout: 10_000,
  });
}

// Killed from outside (a timeout, Ctrl-C): nothing async runs, so kill every group at once.
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(sig, () => {
    for (const c of children) {
      if (c.pid !== undefined) {
        try {
          process.kill(-c.pid, "SIGKILL");
        } catch {
          // Gone.
        }
      }
    }
    reapFakes();
    process.exit(130);
  });
}

interface Person {
  name: string;
  token: string;
}
interface Agent {
  login: string;
  token?: string;
}
interface Repo {
  full_name: string;
  clone_url: string;
}
interface Runner {
  id: string;
  name: string;
}
interface Session {
  id: string;
  runner: string;
  state: string;
  ended_why: string | null;
  ended_by: string | null;
  native_id: string | null;
  resumes?: string | null;
  resumed?: boolean | null;
  fresh_why?: string | null;
}
interface Sessions {
  state: string;
  sessions: Session[];
}

async function main(): Promise<void> {
  children.push(await serve());

  // The program as a person has it: one installed, which GITHOSTD names (release.yml), or else built here.
  const installed = process.env["GITHOSTD"];
  if (installed === undefined)
    execFileSync("cargo", ["build", "--offline", "-q", "-p", "githostd"], {
      cwd: root,
      stdio: "inherit",
    });
  const githostd = installed ?? join(root, "target", "debug", "githost-runner");

  // The person, as an administrator hands one in: made, then signed in once through their link.
  // A sign-in link is made in the administrator's signed-in session, never with a token.
  const { token: admin, session: adminSession } = await claimFirstAdminSession(
    BASE,
    CLAIM,
    "ada",
  );
  await ok("POST", "/api/v3/admin/users", admin, { login: OWNER });
  const link = await ok<{ url: string }>(
    "POST",
    "/api/admin/signin/links",
    adminSession,
    { login: OWNER },
  );
  const { token, session: webSession } = await signInByLink(
    BASE,
    link.url,
    OWNER,
    OWNER,
  );
  const person: Person = { name: OWNER, token };
  // The person's agent, with a token of its own for this test's checks (the session never sees it).
  const repo = await ok<Repo>("POST", "/api/v3/user/repos", person.token, {
    name: `work-${R}`,
  });
  // One the agent may only read: work it makes there can't be pushed.
  const readOnly = await ok<Repo>("POST", "/api/v3/user/repos", person.token, {
    name: `read-${R}`,
    auto_init: true,
  });
  // The person's agent, made as the owner makes one, then given write in these repositories,
  // on one branch: its ended work goes outside that, under the ended/ rule.
  const made = await ok<{ login: string }>(
    "POST",
    "/api/v3/user/agents",
    person.token,
    {
      name: `pilot-${R}`,
      display_name: "Pilot",
    },
  );
  await ok(
    "PUT",
    `/api/v3/repos/${repo.full_name}/collaborators/${encodeURIComponent(made.login)}`,
    person.token,
    {
      permission: "push",
      refs: ["refs/heads/topic"],
    },
  );
  await ok(
    "PUT",
    `/api/v3/repos/${readOnly.full_name}/collaborators/${encodeURIComponent(made.login)}`,
    person.token,
    { permission: "pull" },
  );
  // A token of the agent's own for this test's checks (the session never sees it).
  const minted = await ok<{ token: string }>(
    "POST",
    `/api/v3/users/${made.login}/tokens`,
    person.token,
    {
      name: "e2e checks",
      permissions: { contents: "write", metadata: "read" },
      repositories: [repo.full_name],
      // Given on the person's token, it ends no later than that one does: a day is plenty.
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    },
  );
  const agent: Agent = { login: made.login, token: minted.token };
  const url =
    repo.clone_url !== "" ? repo.clone_url : `${BASE}/${repo.full_name}.git`;
  const dir = repo.full_name.split("/")[1] ?? "work";
  const sessionsPath = `/api/v3/users/${agent.login}/sessions`;

  // Add this machine with a code, as the person and the computer do (tests/runner/join.ts), then point
  // githostd at the fake claude. This sandbox refuses Unix sockets, so the helpers listen on loopback.
  // A Claude Code login that has run once: trust marks the agents' folder trusted in it, as join does
  // (the fake, like `claude --bg`, refuses an untrusted folder).
  mkdirSync(join(home, "claude"), { recursive: true });
  writeFileSync(join(home, "claude", ".claude.json"), '{"numStartups": 1}');
  const joined = await measured("join", () =>
    joinComputer(BASE, {
      session: webSession,
      name: `test-${R}`,
      capacity: 2,
    }),
  );
  writeRunnerHome(home, {
    host: BASE,
    token: joined.token,
    account: joined.account,
    capacity: 2,
  });
  const trust = (): void => {
    execFileSync(githostd, ["trust", "--home", home], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: join(home, "claude") },
      stdio: "inherit",
    });
  };
  trust();
  const cfg = JSON.parse(
    readFileSync(join(home, "config.json"), "utf8"),
  ) as Record<string, unknown>;
  const ours = {
    claude: fake,
    helper: "tcp:127.0.0.1:0",
    tick_secs: 1,
    // Often, so the walk is quick; as a computer is set by default where its rows are measured.
    report_secs: ROWS ? 240 : 5,
    link_look_secs: 1,
    min_free_bytes: 0,
    // Long enough for a slow machine to begin, and short enough to see one that never does.
    begin_secs: 30,
    pass_env: ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"],
  };
  Object.assign(cfg, ours);
  writeFileSync(join(home, "config.json"), JSON.stringify(cfg, null, 2));
  const runners = await ok<{ runners: Runner[] }>(
    "GET",
    "/api/v3/user/runners",
    person.token,
  );
  const runner = must1(
    runners.runners[0],
    "the registered runner isn't listed",
  );

  // What the session does, in its folder.
  const folder = join(home, "agents", agent.login);
  mkdirSync(folder, { recursive: true });
  const script = (only: readonly string[]): string =>
    JSON.stringify({
      // Run again on every resume, so each step is idempotent. githost may already have cloned it.
      sh: [
        `[ -d ${dir} ] || git clone -q ${url} ${dir}`,
        `cd ${dir} && if ! git rev-parse -q --verify refs/heads/topic >/dev/null; then git checkout -qb topic && echo pushed > new.txt && git add new.txt && git commit -qm topic && git push -q origin topic; fi`,
        `echo not committed > ${dir}/scratch.txt`,
        ...only,
      ],
      leave: ["sleep", "600"],
      probeMcp: true,
      takesDeliveries: true,
      idleMs: 2500,
    });
  writeFileSync(
    join(folder, ".fake-claude.json"),
    script([
      `[ -d only-read ] || git clone -q ${BASE}/${readOnly.full_name}.git only-read`,
      `echo not pushable > only-read/held.txt`,
    ]),
  );
  // The computer's network, for its socket alone: it can go silent or be cut.
  const net = await network(PORT);
  const log = createWriteStream(join(tmp, "githostd.log"));
  // On Linux githostd starts no agent unless Claude Code's sandbox can run, and the fake has none. So
  // these stand in for its two programs, and the walk runs on a computer without them.
  const stand = join(tmp, "stand-ins");
  mkdirSync(stand, { recursive: true });
  for (const program of ["bwrap", "socat"])
    writeFileSync(join(stand, program), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  // Run by a path of its own, as Homebrew's link is: an upgrade changes what it leads to.
  const ranAs = join(tmp, "bin", "githost-runner");
  mkdirSync(dirname(ranAs), { recursive: true });
  symlinkSync(githostd, ranAs);
  // On `at` (its home), through `port`: the computer's network, which can be cut, unless another's.
  const startGithostd = (at = home, port = net.port): ChildProcess => {
    const proc = spawn(ranAs, ["--home", at], {
      env: {
        ...process.env,
        PATH: `${stand}:${process.env.PATH ?? ""}`,
        // The sandbox check looks only at these stand-ins, never at the machine's own bubblewrap.
        GITHOSTD_BWRAP_PATH: stand,
        CLAUDE_CONFIG_DIR: join(at, "claude"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GITHOSTD_CHANNEL: `ws://127.0.0.1:${port}/api/runner/channel`,
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    proc.stdout.pipe(log, { end: false });
    proc.stderr.pipe(log, { end: false });
    children.push(proc);
    return proc;
  };
  // Once its socket has opened and githost has it online.
  const connected = async (before: number): Promise<void> => {
    await until("its socket", 120, async () =>
      net.opened() > before ? true : undefined,
    );
    await until("online", 30, async () => {
      const v = await call<{ online: boolean }>(
        "GET",
        "/api/runner",
        joined.token,
      );
      return v.json.online ? true : undefined;
    });
  };
  const runnerProc = await measured("connect", async () => {
    const proc = startGithostd();
    if (ROWS) await connected(0);
    return proc;
  });
  // Nothing is running on it: what the connection itself costs. Minutes of waiting, so only with --rows.
  if (ROWS) {
    await measured("drop, back at once", async () => {
      const before = net.opened();
      net.cut();
      await connected(before);
    });
    await measured("idle for 10 minutes", () => sleep(600_000));
    // As a laptop that sleeps: githostd stops where it is, its socket goes, and later it goes on.
    await measured("away for 6 minutes, past the grace, and back", async () => {
      const before = net.opened();
      const pid = must1(runnerProc.pid, "githostd has no pid");
      process.kill(-pid, "SIGSTOP");
      net.cut();
      await sleep(360_000);
      process.kill(-pid, "SIGCONT");
      await connected(before);
    });
  }
  // When it last asked for work over HTTP, and left: never, unless the drops above had it do so.
  const baseline = await ok<{
    asked_at: number | null;
    left_at: number | null;
  }>("GET", "/api/runner", joined.token);
  must(
    ROWS || (baseline.asked_at === null && baseline.left_at === null),
    `before any work: ${JSON.stringify(baseline)}`,
  );
  // The githostd running now: the last check before `leave` starts it again.
  let current = runnerProc;
  // The computer's page in settings, as the person sees it signed in.
  const computerPage = async (): Promise<string> => {
    const r = await fetch(new URL(`/settings/runners/${runner.id}`, BASE), {
      headers: { cookie: `githost_session=${webSession}` },
      redirect: "manual",
    });
    const text = await r.text();
    must(r.status === 200, `the computer's page → ${r.status}`);
    return text;
  };

  let session = "";
  const state = async (): Promise<Sessions> =>
    ok<Sessions>("GET", sessionsPath, person.token);
  // To its end: a page holds one stored part, and `Link` names the next. A transcript githost hasn't
  // got yet is "not yet" to the caller; githost failing is an error.
  const readTranscript = async (path: string): Promise<Answer<unknown>> => {
    let text = "";
    let at = path;
    for (let n = 0; n < 50; n++) {
      const a = await call("GET", at, person.token);
      must(a.status < 500, `GET ${at} → ${a.status}: ${a.text.slice(0, 300)}`);
      text += a.text;
      const next = /<([^>]+)>; rel="next"/.exec(a.headers.get("link") ?? "");
      // What the stand-in did is JSON inside a message.
      if (next?.[1] === undefined)
        return { ...a, text: text.replaceAll('\\"', '"') };
      const to = new URL(next[1], BASE);
      at = to.pathname + to.search;
    }
    throw new Error(`more than 50 pages at ${path}`);
  };
  const transcript = async (): Promise<Answer<unknown>> =>
    readTranscript(`${sessionsPath}/${session}/transcript?offset=0`);

  await check(
    "start: the start act runs a session on githostd, and it goes running",
    async () => {
      await measured("start, until it runs", async () => {
        const s = await ok<Session>("POST", sessionsPath, person.token, {
          runner: runner.id,
          repos: [repo.full_name],
          message: "Push a topic branch.",
        });
        session = s.id;
        await until("running", 120, async () =>
          (await state()).sessions[0]?.state === "running" ? true : undefined,
        );
      });
    },
  );

  await check(
    "the session runs with the plugin githostd carries, with nothing set for it",
    () => {
      const rows = JSON.parse(
        readFileSync(join(home, "claude", "fake", "roster.json"), "utf8"),
      ) as { flags: { pluginDir?: string } }[];
      const given = rows[0]?.flags.pluginDir ?? "";
      must(
        given.startsWith(join(realpathSync(home), "plugin")) ||
          given.startsWith(join(home, "plugin")),
        `the session's plugin folder is ${given}`,
      );
      for (const f of [".claude-plugin/plugin.json", "hooks/register.ts"])
        must(
          readFileSync(join(given, f), "utf8") ===
            readFileSync(join(root, "plugins", "githost", f), "utf8"),
          `${f} isn't githost's plugin's`,
        );
      return Promise.resolve();
    },
  );

  // The runner's own view of itself, with its credential (docs/contributing/runners.md).
  const runnerToken = readFileSync(join(home, "runner-token"), "utf8").trim();
  interface RunnerView {
    readonly asked_at: number | null;
    readonly online: boolean;
    readonly left_at: number | null;
    readonly left_how: string | null;
  }
  const runnerView = async (): Promise<RunnerView> =>
    ok<RunnerView>("GET", "/api/runner", runnerToken);
  /** Whether its owner's list of computers has it online, which the Account answers by itself. */
  const listedOnline = async (): Promise<boolean | undefined> =>
    (
      await ok<{
        runners: readonly { readonly id: string; readonly online: boolean }[];
      }>("GET", "/api/v3/user/runners", person.token)
    ).runners.find((r) => r.id === runner.id)?.online;

  await check(
    "socket: the computer took its start down its socket, online, and never asked for work over HTTP",
    async () => {
      const v = await runnerView();
      must(v.online, `online is ${String(v.online)}`);
      must(
        v.asked_at === baseline.asked_at,
        `it took over HTTP at ${String(v.asked_at)}`,
      );
      must(v.left_at === baseline.left_at, `it left at ${String(v.left_at)}`);
      must((await listedOnline()) === true, "its owner's list has it offline");
    },
  );

  // The machine door on a person's own computer (program#474): nothing reaches into it, so githost asks down the
  // runner's socket and githost-runner dials back (docs/contributing/runners.md, "The door on a person's own
  // computer"). Its person opens the agent's folder and a terminal there, as the machine page does; anyone
  // else is turned away before learning whether it's connected.
  await check(
    "the machine door: its person lists the agent's folder and types in a terminal there, through the runner's own connection",
    async () => {
      const query = new URLSearchParams({ agent: agent.login, path: "" });
      const listed = await until("the folder's list", 60, async () => {
        const r = await fetch(
          new URL(`/-/machine/ls?${query.toString()}`, BASE),
          {
            headers: { cookie: `githost_session=${webSession}` },
            redirect: "manual",
          },
        );
        const text = await r.text();
        must(r.status < 500, `ls → ${r.status}: ${text.slice(0, 300)}`);
        return r.status === 200 ? text : undefined;
      });
      must(
        Array.isArray(Reflect.get(Object(JSON.parse(listed)), "entries")),
        `ls answered ${listed.slice(0, 300)}`,
      );
      const stranger = await fetch(
        new URL(`/-/machine/ls?${query.toString()}`, BASE),
        {
          redirect: "manual",
        },
      );
      await stranger.body?.cancel();
      must(
        stranger.status !== 200,
        "somebody signed out listed the computer's folder",
      );
      // Signed in, an administrator even, but not the computer's person: turned away, by auth or by the queue.
      const other = await fetch(
        new URL(`/-/machine/ls?${query.toString()}`, BASE),
        {
          headers: { cookie: `githost_session=${adminSession}` },
          redirect: "manual",
        },
      );
      const otherSaid = await other.text();
      must(
        other.status === 403 || other.status === 404,
        `another person signed in → ${other.status}: ${otherSaid.slice(0, 200)}`,
      );
      console.log(
        `  another person signed in: ${other.status} ${otherSaid.slice(0, 120)}`,
      );
      // A terminal: a live connection, piped through the dial-back.
      const url = `${BASE.replace("http", "ws")}/-/machine/shell?${new URLSearchParams({ agent: agent.login, cols: "80", rows: "24" }).toString()}`;
      const withHeaders: Record<string, unknown> = {
        headers: { Origin: BASE, Cookie: `githost_session=${webSession}` },
      };
      const made: unknown = Reflect.construct(WebSocket, [url, withHeaders]);
      if (!(made instanceof WebSocket)) throw new Error("no socket");
      const ws = made;
      ws.binaryType = "arraybuffer";
      const decode = new TextDecoder();
      let seen = "";
      let bytes = 0;
      let closed: number | undefined;
      ws.addEventListener("message", (e) => {
        if (!(e.data instanceof ArrayBuffer)) return;
        bytes += e.data.byteLength;
        seen += decode.decode(e.data, { stream: true });
        if (ws.readyState === WebSocket.OPEN)
          ws.send(JSON.stringify({ ack: bytes }));
      });
      ws.addEventListener("close", (e) => {
        closed = e.code;
      });
      try {
        await until("the terminal open", 30, async () =>
          ws.readyState === WebSocket.OPEN
            ? true
            : closed !== undefined
              ? Promise.reject(
                  new Error(`the terminal closed: ${String(closed)}`),
                )
              : undefined,
        );
        const mark = `door-${R}`;
        ws.send(
          new TextEncoder().encode(
            `echo ${mark.slice(0, 4)}""${mark.slice(4)}\r`,
          ),
        );
        await until("what the terminal echoed", 30, async () =>
          seen.includes(mark) ? true : undefined,
        );
      } finally {
        ws.close();
      }
    },
  );

  await check(
    "the session pushed with its session token through githostd's credential helper",
    async () => {
      const line = await until("refs/heads/topic", 60, async () => {
        const l = git(tmp, "ls-remote", authed(url, agent), "refs/heads/topic");
        return l !== "" ? l : undefined;
      });
      // A push with a session token records the session as its commits' provenance.
      const sha = line.split(/\s+/)[0] ?? "";
      const p = await ok<{ sessions: { url: string }[] }>(
        "GET",
        `/api/v3/repos/${repo.full_name}/provenance/${sha}`,
        person.token,
      );
      const want = `/agents/${agent.login}/sessions/${session}`;
      must(
        p.sessions.some((x) => x.url.endsWith(want)),
        `the push's provenance doesn't name the session (${want}): ${JSON.stringify(p.sessions)}`,
      );
    },
  );

  await check(
    "what it hasn't pushed: githost names the file, and not what it says",
    async () => {
      const said = await until("what it hasn't pushed", 30, async () => {
        const r = await call(
          "GET",
          `${sessionsPath}/${session}/changes`,
          person.token,
        );
        // A slow machine's first look can come between two of the turn's commands.
        return r.status === 200 && r.text.includes('"scratch.txt"')
          ? r.text
          : undefined;
      });
      console.log(`  ${said}`);
      must(!said.includes("not committed"), "it says what the file holds");
    },
  );

  await check(
    "idle: githost sees it asleep, and its transcript shows the MCP accepted the session token",
    async () => {
      await until("asleep", 60, async () =>
        (await state()).state === "asleep" ? true : undefined,
      );
      const t = await until("transcript", 30, async () => {
        const r = await transcript();
        return r.status === 200 && r.text.includes("mcp_probe") ? r : undefined;
      });
      must(
        /"type":"mcp","server":"githost","ok":true/.test(t.text),
        `no helper headers: ${t.text.slice(0, 400)}`,
      );
      must(
        /"type":"mcp_probe","server":"githost","status":200/.test(t.text),
        `/mcp didn't take the token: ${grep(t.text, "mcp_probe")}`,
      );
      must(
        /"status":0/.test(grep(t.text, "git push")),
        `the push failed: ${grep(t.text, "git push")}`,
      );
    },
  );

  await check(
    "the process the session left running was stopped when it slept, with a record",
    async () => {
      const rec = readFileSync(join(home, "records.jsonl"), "utf8");
      must(
        /"state":"asleep".*"swept":\[\{[^\]]*sleep 600/.test(rec),
        `no sweep recorded: ${grep(rec, "asleep")}`,
      );
    },
  );

  await check(
    "wake (the act): resumed with its conversation, then asleep again",
    async () => {
      // The conversation it was in before the wake (Claude Code's own session id).
      const before =
        (await state()).sessions.find((x) => x.id === session)?.native_id ?? "";
      must(before !== "", "the session has no native id before the wake");
      const r = await call(
        "POST",
        `${sessionsPath}/${session}/wake`,
        person.token,
      );
      must(r.status === 202, `wake → ${r.status} ${r.text}`);
      await until("running", 60, async () =>
        (await state()).state === "running" ? true : undefined,
      );
      await until("asleep again", 90, async () =>
        (await state()).state === "asleep" ? true : undefined,
      );
      // A wake with nothing to say takes no turn and writes nothing: what shows it resumed is the
      // same conversation afterwards, with the first turn's lines still in its transcript.
      const after =
        (await state()).sessions.find((x) => x.id === session)?.native_id ?? "";
      must(after === before, `woke into ${after}, not ${before}`);
      const t = await transcript();
      must(
        t.text.includes("done for now"),
        "the transcript lost the first turn's lines",
      );
    },
  );

  await check(
    "wake (a mention from its person): githost wakes it on its own",
    async () => {
      await ok("POST", `/api/v3/repos/${repo.full_name}/issues`, person.token, {
        title: "Over to you",
        body: `@${agent.login} please look`,
      });
      await until("running after the mention", 180, async () =>
        (await state()).state === "running" ? true : undefined,
      );
      await until("asleep after the mention", 90, async () =>
        (await state()).state === "asleep" ? true : undefined,
      );
    },
  );

  await check(
    "a comment on its issue that doesn't name it: a colleague's leaves it asleep, and its person's wakes it (githost#1106)",
    async () => {
      const issues = `/api/v3/repos/${repo.full_name}/issues`;
      // Somebody else who can write there.
      const invited = await ok<{ id: number }>(
        "PUT",
        `/api/v3/repos/${repo.full_name}/collaborators/ada`,
        person.token,
        { permission: "push" },
      );
      await ok(
        "PATCH",
        `/api/v3/user/repository_invitations/${String(invited.id)}`,
        admin,
      );
      // Its person's own issue, which it neither opened nor is named in.
      const issue = await ok<{ number: number }>("POST", issues, person.token, {
        title: "Seats for the concert",
        body: "Nobody may take more than 4.",
      });
      await ok("PATCH", `${issues}/${String(issue.number)}`, person.token, {
        assignees: [agent.login],
      });
      const slept = async (what: string): Promise<void> => {
        await until(`running after ${what}`, 180, async () =>
          (await state()).state === "running" ? true : undefined,
        );
        await until(`asleep after ${what}`, 90, async () =>
          (await state()).state === "asleep" ? true : undefined,
        );
      };
      await slept("the assignment");
      const says = async (token: string, body: string): Promise<number> => {
        await ok("POST", `${issues}/${String(issue.number)}/comments`, token, {
          body,
        });
        return Date.now();
      };
      // Longer than a wake takes: its person's, below, is timed beside it.
      const quiet = (await says(admin, "Noted.")) + 45_000;
      while (Date.now() < quiet) {
        const { state: now } = await state();
        must(now === "asleep", `${String(now)} after a colleague's comment`);
        await sleep(500);
      }
      const at = await says(person.token, "Not more than 3, not 4.");
      await until("running after its person's comment", 180, async () =>
        (await state()).state === "running" ? true : undefined,
      );
      const secs = (Date.now() - at) / 1000;
      console.log(`  awake ${secs.toFixed(1)} s after its person's comment`);
      must(secs < 45, "a wake takes longer than the colleague's was watched");
      await until("asleep again", 90, async () =>
        (await state()).state === "asleep" ? true : undefined,
      );
    },
  );

  await check(
    "a dropped connection: silent, then cut, with a session running, which goes on running",
    async () => {
      // A long turn, so the session runs throughout.
      const script = join(folder, ".fake-claude.json");
      const was = readFileSync(script, "utf8");
      const busy = JSON.parse(was) as Record<string, unknown>;
      writeFileSync(script, JSON.stringify({ ...busy, busyMs: 150_000 }));
      const r = await call(
        "POST",
        `${sessionsPath}/${session}/wake`,
        person.token,
      );
      must(r.status >= 200 && r.status < 300, `wake → ${r.status} ${r.text}`);
      const mine = async () =>
        (await state()).sessions.find((x) => x.id === session);
      await until("running", 60, async () =>
        (await mine())?.state === "running" ? true : undefined,
      );
      const native = (await mine())?.native_id;
      const still = async (when: string): Promise<void> => {
        const s = await mine();
        if (s === undefined) throw new Error(`${when}: no such session`);
        must(s.state === "running", `${when}: githost says ${String(s.state)}`);
        must(s.native_id === native, `${when}: another conversation`);
        must((await runnerView()).online, `${when}: githost says it's offline`);
      };
      // Undisturbed until now, it has never asked for work over HTTP.
      const quiet = await runnerView();
      must(
        quiet.asked_at === baseline.asked_at,
        `it took over HTTP at ${String(quiet.asked_at)}`,
      );
      // As a laptop that slept or changed networks: nothing passes, and nobody is told. githostd
      // pings each minute, and gives up on one not answered.
      let before = net.opened();
      net.silence();
      await until("a new socket after the silence", 100, async () =>
        net.opened() > before ? true : undefined,
      );
      await until("online after the silence", 30, async () =>
        (await runnerView()).online ? true : undefined,
      );
      await still("after the silence");
      before = net.opened();
      net.cut();
      await until("gone as it's cut", 30, async () =>
        (await runnerView()).left_at !== null ? true : undefined,
      );
      await until("a new socket after the cut", 60, async () =>
        net.opened() > before && (await runnerView()).online ? true : undefined,
      );
      await still("after the cut");
      // And work still comes down it: the turn ends, the session sleeps.
      writeFileSync(script, was);
      await until("asleep", 180, async () =>
        (await mine())?.state === "asleep" ? true : undefined,
      );
    },
  );

  // Six minutes of waiting, so only with --lost (githost#229, githost#237).
  if (LOST)
    await check(
      "away past the grace with sessions running: one line naming the computer, which says when it's back; one woken meanwhile starts on another of the person's computers, and says why",
      async () => {
        // A second agent at work on it too, which is woken while it's away (githost#237). The first
        // stays asleep there, as the steps after this one need it.
        const { login: mover } = await ok<{ login: string }>(
          "POST",
          "/api/v3/user/agents",
          person.token,
          {
            name: `mover-${R}`,
            repositories: [repo.full_name],
            role: "read",
          },
        );
        const moverPath = `/api/v3/users/${mover}/sessions`;
        const busyHere = join(home, "agents", mover);
        mkdirSync(busyHere, { recursive: true });
        writeFileSync(
          join(busyHere, ".fake-claude.json"),
          JSON.stringify({
            sh: ["true"],
            busyMs: 600_000,
            leave: ["sleep", "600"],
            idleMs: 600_000,
          }),
        );
        const moverSessions = async (): Promise<
          (Session & { overflowed?: string | null; runner?: string | null })[]
        > => (await ok<Sessions>("GET", moverPath, person.token)).sessions;
        const script = join(folder, ".fake-claude.json");
        const was = readFileSync(script, "utf8");
        const busy = JSON.parse(was) as Record<string, unknown>;
        writeFileSync(script, JSON.stringify({ ...busy, busyMs: 600_000 }));
        const mine = async () =>
          (await state()).sessions.find((x) => x.id === session);
        // Settled from the step before, so "running" below is this wake's, taken by githostd.
        await until("asleep before the wake", 120, async () =>
          (await mine())?.state === "asleep" ? true : undefined,
        );
        const r = await call(
          "POST",
          `${sessionsPath}/${session}/wake`,
          person.token,
        );
        must(r.status >= 200 && r.status < 300, `wake → ${r.status} ${r.text}`);
        await until("running", 60, async () =>
          (await mine())?.state === "running" ? true : undefined,
        );
        // Its runner's word, not only the wake's: a report of it running.
        await sleep(5_000);
        must((await mine())?.state === "running", "not running after the wake");
        const { id: moving } = await ok<Session>(
          "POST",
          moverPath,
          person.token,
          {
            runner: runner.id,
            message: "Keep at it.",
          },
        );
        await until("the second agent running", 120, async () =>
          (await moverSessions()).find((x) => x.id === moving)?.state ===
          "running"
            ? true
            : undefined,
        );
        await sleep(5_000);
        type Notice = {
          unread: boolean;
          subject: { title: string; html_url: string };
        };
        const notices = async (): Promise<Notice[]> =>
          ok<Notice[]>("GET", "/api/v3/user/notices?all=true", person.token);
        const name = runner.name;
        const line = async (): Promise<Notice | undefined> =>
          (await notices()).find((n) => n.subject.title.startsWith(name + " "));
        must((await line()) === undefined, "a line before it went");
        // As a laptop closed: githostd stops where it is, and its socket goes.
        const before = net.opened();
        const pid = must1(current.pid, "githostd has no pid");
        process.kill(-pid, "SIGSTOP");
        net.cut();
        const cutAt = Date.now();
        const gone = await until("the line", 600, async () => line());
        const goneIn = Math.round((Date.now() - cutAt) / 1000);
        must(
          gone.subject.title ===
            `${name} went offline. 2 of your agents go on when it's back`,
          `the line says ${JSON.stringify(gone)}`,
        );
        must(gone.unread, "the line is read already");
        console.log(
          `  said, ${String(goneIn)} s after it went: ${gone.subject.title}`,
        );
        // Another of the person's computers, online on its own network: woken now, the second agent
        // starts there, in a new conversation, and says why (githost#237).
        const home2 = mkdtempSync(join(shortBase, "gd2-"));
        mkdirSync(join(home2, "claude"), { recursive: true });
        writeFileSync(
          join(home2, "claude", ".claude.json"),
          '{"numStartups": 1}',
        );
        const other = await joinComputer(BASE, {
          session: webSession,
          name: `other-${R}`,
          capacity: 2,
        });
        writeRunnerHome(home2, {
          host: BASE,
          token: other.token,
          account: other.account,
          capacity: 2,
        });
        execFileSync(githostd, ["trust", "--home", home2], {
          env: { ...process.env, CLAUDE_CONFIG_DIR: join(home2, "claude") },
          stdio: "inherit",
        });
        writeFileSync(
          join(home2, "config.json"),
          JSON.stringify(
            {
              ...(JSON.parse(
                readFileSync(join(home2, "config.json"), "utf8"),
              ) as Record<string, unknown>),
              ...ours,
            },
            null,
            2,
          ),
        );
        const there = join(home2, "agents", mover);
        mkdirSync(there, { recursive: true });
        writeFileSync(
          join(there, ".fake-claude.json"),
          JSON.stringify({
            sh: ["true"],
            leave: ["sleep", "600"],
            idleMs: 600_000,
          }),
        );
        const proc2 = startGithostd(home2, PORT);
        let otherId = "";
        try {
          await until("the other computer online", 120, async () => {
            const v = await call<{ online: boolean }>(
              "GET",
              "/api/runner",
              other.token,
            );
            return v.json.online ? true : undefined;
          });
          const { runners: listed } = await ok<{ runners: Runner[] }>(
            "GET",
            "/api/v3/user/runners",
            person.token,
          );
          otherId = must1(
            listed.find((x) => x.name === `other-${R}`)?.id,
            "the other computer isn't listed",
          );
          const woke = await call(
            "POST",
            `${moverPath}/${moving}/wake`,
            person.token,
          );
          must(
            woke.status >= 200 && woke.status < 300,
            `the second agent's wake → ${woke.status} ${woke.text}`,
          );
          await sleep(3_000);
          console.log(
            `  after the wake: ${JSON.stringify(
              (await moverSessions()).map((x) => [
                x.id,
                x.state,
                x.runner,
                x.resumes,
                x.overflowed,
              ]),
            )}`,
          );
          const moved = await until(
            "started on the other computer",
            120,
            async () =>
              (await moverSessions()).find(
                // A new conversation, so it resumes nothing: the one marked as moved off an offline computer.
                (x) =>
                  x.id !== moving &&
                  x.overflowed === "offline" &&
                  x.state === "running",
              ),
          );
          const left = (await moverSessions()).find((x) => x.id === moving);
          must(
            moved.runner === otherId && moved.overflowed === "offline",
            `the new session: runner ${String(moved.runner)} (the other is ${otherId}), overflowed ${String(moved.overflowed)}`,
          );
          must(
            left?.state === "stopping",
            `the one left on the computer that's away is ${String(left?.state)}`,
          );
          const page = await fetch(
            new URL(`/agents/${mover}?tab=sessions`, BASE),
            {
              headers: { cookie: `githost_session=${webSession}` },
              redirect: "manual",
            },
          );
          const words = (await page.text())
            .replaceAll(/<[^>]+>/g, " ")
            .replaceAll(/&#x27;|&#39;|&apos;|&rsquo;|\u2019/g, "'")
            .replaceAll(/\s+/g, " ");
          const why =
            /[^.]{0,80}because the computer its last one is on was offline[^.]{0,40}/i.exec(
              words,
            )?.[0];
          must(why !== undefined, "the agent's page doesn't say why it moved");
          console.log(`  moved: ${String(why).trim()}`);
          writeFileSync(script, was);
          process.kill(-pid, "SIGCONT");
          await connected(before);
          // Back, the computer is told to stop what was left on it.
          const ended = await until(
            "the one left there ended",
            120,
            async () => {
              const x = (await moverSessions()).find((y) => y.id === moving);
              return x?.state === "ended" ? x : undefined;
            },
          );
          console.log(
            `  the one left there: ended, ${String(ended.ended_why)}`,
          );
          await ok("POST", `${moverPath}/${moved.id}/cancel`, person.token);
        } finally {
          // Whatever happened: the first computer goes on, and the other goes, so no later start is
          // placed on it.
          writeFileSync(script, was);
          process.kill(-pid, "SIGCONT");
          await stopGroup(proc2);
          if (otherId !== "")
            await call(
              "DELETE",
              `/api/v3/user/runners/${otherId}`,
              person.token,
            );
        }
        const backAt = Date.now();
        const back = await until("back online", 300, async () => {
          const n = await line();
          return n?.subject.title === `${name} is back online` ? n : undefined;
        });
        must(!back.unread, "the line that it's back is unread");
        must(
          (await notices()).filter((n) =>
            n.subject.title.startsWith(name + " "),
          ).length === 1,
          "more than one line for the computer",
        );
        must(
          back.subject.html_url.endsWith("/settings/runners/" + runner.id),
          `the line points at ${back.subject.html_url}, not the computer's page`,
        );
        console.log(
          `  then, ${String(Math.round((Date.now() - backAt) / 1000))} s after it connected: ${back.subject.title} (${back.subject.html_url})`,
        );
      },
    );

  // What a person asks for while their computer is off (githost#1156).
  await check(
    "starts a person asks for while the computer is off wait for it: back, one begins by itself, one whose issue was closed meanwhile doesn't and says why, and one called off is over at once",
    async () => {
      const names = ["waits", "closed", "off"] as const;
      /** The person's list of agents, whose waiting start says what it waits for. */
      type Listed = {
        login: string;
        waiting_for: { reason?: string; lasts?: boolean } | null;
      };
      const before = net.opened();
      await stopGroup(current);
      await until("gone", 60, async () => {
        const v = await call<{ online: boolean }>(
          "GET",
          "/api/runner",
          joined.token,
        );
        return v.json.online ? undefined : true;
      });
      const asked = new Map<
        string,
        { login: string; path: string; id: string; issue: number }
      >();
      for (const name of names) {
        const { login } = await ok<{ login: string }>(
          "POST",
          "/api/v3/user/agents",
          person.token,
          {
            name: `${name}-${R}`,
            repositories: [repo.full_name],
            role: "read",
          },
        );
        const at = join(home, "agents", login);
        mkdirSync(at, { recursive: true });
        writeFileSync(
          join(at, ".fake-claude.json"),
          JSON.stringify({ sh: ["true"], idleMs: 600_000 }),
        );
        const { number } = await ok<{ number: number }>(
          "POST",
          `/api/v3/repos/${repo.full_name}/issues`,
          person.token,
          { title: `Tonight: ${name}` },
        );
        const path = `/api/v3/users/${login}/sessions`;
        const { id } = await ok<Session>("POST", path, person.token, {
          runner: runner.id,
          goal: { repo: repo.full_name, number },
          message: "Tonight, please.",
        });
        asked.set(name, { login, path, id, issue: number });
      }
      const of = (name: (typeof names)[number]) =>
        must1(asked.get(name), name + " wasn't started");
      const now = async (name: (typeof names)[number]) => {
        const { path, id } = of(name);
        const { sessions } = await ok<Sessions>("GET", path, person.token);
        return must1(
          sessions.find((x) => x.id === id),
          name + "'s session isn't listed",
        );
      };
      for (const name of names)
        await until(name + " held for the computer", 60, async () => {
          const agents = await ok<Listed[]>(
            "GET",
            "/api/v3/user/agents?sort=tree&per_page=100",
            person.token,
          );
          const waits = agents.find(
            (a) => a.login === of(name).login,
          )?.waiting_for;
          return waits?.reason === "offline" && waits.lasts === true
            ? true
            : undefined;
        });
      await ok(
        "PATCH",
        `/api/v3/repos/${repo.full_name}/issues/${of("closed").issue}`,
        person.token,
        { state: "closed" },
      );
      await ok(
        "POST",
        `${of("off").path}/${of("off").id}/cancel`,
        person.token,
      );
      await until("called off with the computer still off", 30, async () =>
        (await now("off")).state === "ended" ? true : undefined,
      );
      must(
        (await now("waits")).state === "starting",
        "the one still waiting isn't starting",
      );
      const backAt = Date.now();
      current = startGithostd();
      await connected(before);
      await until("the one still wanted running", 180, async () =>
        (await now("waits")).state === "running" ? true : undefined,
      );
      console.log(
        `  began ${String(Math.round((Date.now() - backAt) / 1000))} s after githost-runner was started`,
      );
      const dropped = await until(
        "the one whose issue was closed ended",
        60,
        async () => {
          const x = await now("closed");
          return x.state === "ended" ? x : undefined;
        },
      );
      must(
        dropped.native_id === null &&
          String(dropped.ended_why).includes(
            "its issue was closed while it waited",
          ),
        `it ended as ${JSON.stringify(dropped)}`,
      );
      must((await now("off")).native_id === null, "the one called off ran");
      const { path, id } = of("waits");
      await ok("POST", `${path}/${id}/cancel`, person.token);
      await until("stopped again", 120, async () =>
        (await now("waits")).state === "ended" ? true : undefined,
      );
    },
  );

  await check(
    "stop: ended, by the person, with the unpushed work on ended/<agent>/<time>",
    async () => {
      // More than one push takes (githost#904), in a public repository, where each part builds on packs no clone sees.
      const visible = (isPrivate: boolean) =>
        ok("PATCH", `/api/v3/repos/${repo.full_name}`, person.token, {
          private: isPrivate,
        });
      await visible(false);
      const large = ["one", "two", "three"].map((n) => `large/${n}.bin`);
      const work = join(folder, repo.full_name.split("/")[1] ?? "work");
      mkdirSync(join(work, "large"));
      for (const at of large)
        writeFileSync(join(work, at), randomBytes(40_000_000));
      // Kept in Git LFS (githost#975): a commit has only a pointer to each. Two versions committed as git-lfs does it,
      // and one file that isn't committed.
      const versions = ["the first picture", "the second picture"];
      const oidOf = (holds: string) =>
        createHash("sha256").update(holds).digest("hex");
      const pointer = (holds: string) =>
        `version https://git-lfs.github.com/spec/v1\noid sha256:${oidOf(holds)}\nsize ${String(holds.length)}`;
      for (const holds of versions) {
        const oid = oidOf(holds);
        const own = join(
          work,
          ".git/lfs/objects",
          oid.slice(0, 2),
          oid.slice(2, 4),
        );
        mkdirSync(own, { recursive: true });
        writeFileSync(join(own, oid), holds);
        writeFileSync(join(work, "kept.png"), `${pointer(holds)}\n`);
        git(work, "add", "kept.png");
        git(
          work,
          "-c",
          "user.name=a",
          "-c",
          "user.email=a@b.c",
          "commit",
          "-qm",
          holds,
        );
        writeFileSync(join(work, "kept.png"), holds);
      }
      const uncommitted = "a third, not committed";
      writeFileSync(join(work, "new.png"), uncommitted);
      writeFileSync(join(work, ".gitattributes"), "*.png filter=lfs -text\n");
      const r = await call(
        "POST",
        `${sessionsPath}/${session}/cancel`,
        person.token,
      );
      must(r.status === 202, `stop → ${r.status} ${r.text}`);
      const s = await until("ended", 300, async () => {
        const x = (await state()).sessions.find((y) => y.id === session);
        return x?.state === "ended" ? x : undefined;
      });
      // git signs in to a public repository only when asked to, and isn't listed its saved work until it does.
      await visible(true);
      must(s.ended_by === person.name, `ended_by ${String(s.ended_by)}`);
      const refs = git(
        tmp,
        "ls-remote",
        authed(url, agent),
        `refs/heads/ended/${agent.login}/*`,
      );
      const ref = refs.split(/\s+/)[1] ?? "";
      must(ref !== "", "no ended branch");
      const check = join(tmp, "check");
      git(tmp, "clone", "-q", authed(url, agent), check);
      git(check, "fetch", "-q", "origin", `${ref}:refs/e2e/kept`);
      must(
        git(check, "show", "refs/e2e/kept:scratch.txt") === "not committed",
        "scratch.txt isn't on the ended branch",
      );
      for (const at of large)
        must(
          git(check, "rev-parse", `refs/e2e/kept:${at}`) ===
            git(work, "hash-object", at),
          `${at} isn't on the ended branch as it was`,
        );
      for (const [at, holds] of [
        ["kept.png", versions.at(-1) ?? ""],
        ["new.png", uncommitted],
      ] as const)
        must(
          git(check, "show", `refs/e2e/kept:${at}`) === pointer(holds),
          `${at} isn't the pointer to its file`,
        );
      const asked = await fetch(`${url}/info/lfs/objects/batch`, {
        method: "POST",
        headers: {
          authorization: `Basic ${Buffer.from(`${person.name}:${person.token}`).toString("base64")}`,
          "content-type": "application/vnd.git-lfs+json",
        },
        body: JSON.stringify({
          operation: "download",
          objects: [...versions, uncommitted].map((holds) => ({
            oid: oidOf(holds),
            size: holds.length,
          })),
        }),
      });
      const batch: unknown = await asked.json();
      const said = JSON.stringify(batch);
      must(
        asked.status === 200 &&
          !said.includes('"error"') &&
          said.split('"download"').length === 4,
        `not every file kept in Git LFS is on githost: ${said}`,
      );
      const parts = git(
        check,
        "log",
        "--format=%s",
        "--grep=^Part ",
        "refs/e2e/kept",
      ).split("\n");
      must(
        (parts[0] ?? "").startsWith("Part "),
        "120 MB went without a part before the last",
      );
      console.log(`  120 MB, in ${String(parts.length + 1)} pushes`);
      // Authored as the agent's own commits are (githost's git identity for it, from the job).
      const fmt = "--format=%an <%ae>";
      const author = git(check, "log", "-1", fmt, "refs/e2e/kept");
      const own = git(check, "log", "-1", fmt, "origin/topic");
      must(
        author === own &&
          author.includes(`+${agent.login.replace("/", ".")}@noreply.`),
        `the ended commit's author is ${author}; the agent's own commit's is ${own}`,
      );
      must(
        git(check, "log", "-1", "--format=%cn", "refs/e2e/kept") ===
          "githost-runner",
        "the ended commit's committer isn't githost-runner",
      );
      // Create-only: the agent can't move or delete its ended work, even with the same ref name.
      const topic = git(check, "rev-parse", "origin/topic");
      for (const spec of [`+${topic}:${ref}`, `:${ref}`]) {
        let refused = false;
        try {
          git(check, "push", "-q", authed(url, agent), spec);
        } catch {
          refused = true;
        }
        must(refused, `the agent's push ${spec} wasn't refused`);
      }
      must(
        git(tmp, "ls-remote", authed(url, agent), ref).startsWith(
          git(check, "rev-parse", "refs/e2e/kept"),
        ),
        "the ended branch moved",
      );
      // What it's kept to still holds outside ended/: another branch is refused.
      let outside = false;
      try {
        git(
          check,
          "push",
          "-q",
          authed(url, agent),
          `${topic}:refs/heads/elsewhere`,
        );
      } catch {
        outside = true;
      }
      must(outside, "a push outside the agent's branch wasn't refused");
    },
  );

  await check(
    "stop: the person is told of work that couldn't be pushed, once, and it's in a bundle in the folder",
    async () => {
      const said = `${agent.login}'s session ended with work in ${readOnly.full_name} that couldn't be pushed: it's only in the agent's folder where it ran`;
      try {
        const told = async (): Promise<number> => {
          const list = await ok<{ subject: { title: string } }[]>(
            "GET",
            "/api/v3/user/notices",
            person.token,
          );
          const titles = list.map((n) => n.subject.title);
          must(
            !titles.some((t) => t.includes("couldn't be pushed") && t !== said),
            `told something else: ${JSON.stringify(titles)}`,
          );
          return titles.filter((t) => t === said).length;
        };
        await until("the notice", 60, async () =>
          (await told()) > 0 ? true : undefined,
        );
        must((await told()) === 1, "told more than once");
        // The bundle, and beside it what it's of (ended.rs `Beside`).
        const held = readdirSync(join(folder, ".githost-kept")).toSorted();
        const name = held[0]?.replace(/\.bundle$/, "") ?? "";
        must(
          JSON.stringify(held) ===
            JSON.stringify([`${name}.bundle`, `${name}.json`]),
          `the folder's bundles: ${JSON.stringify(held)}`,
        );
      } finally {
        // Taken out, as its person would once they have it: a folder with work only in it outlives its agent.
        rmSync(join(folder, "only-read"), { recursive: true });
        writeFileSync(join(folder, ".fake-claude.json"), script([]));
      }
    },
  );

  await check(
    "Remote Control: githost says whether the session's link is live, since when, and why not",
    async () => {
      const other = await ok<{ login: string }>(
        "POST",
        "/api/v3/user/agents",
        person.token,
        {
          name: `remote-${R}`,
        },
      );
      const at = join(home, "agents", other.login);
      mkdirSync(at, { recursive: true });
      writeFileSync(join(at, ".fake-claude.json"), '{"stayAlive": true}');
      const path = `/api/v3/users/${other.login}/sessions`;
      const s = await ok<Session>("POST", path, person.token, {
        runner: runner.id,
        message: "Stay up.",
        remote_control: true,
      });
      interface Link {
        readonly live: boolean;
        readonly since: string;
        readonly cause?: string;
      }
      const link = async (live: boolean): Promise<Link> =>
        until(`a link ${live ? "up" : "down"}`, 120, async () => {
          const l = (
            await ok<{
              sessions: { remote_control_link: Link | null }[];
            }>("GET", path, person.token)
          ).sessions[0]?.remote_control_link;
          return l?.live === live ? l : undefined;
        });
      const up = await link(true);
      must(up.cause === undefined, `up, with a cause: ${JSON.stringify(up)}`);
      const knobs = join(home, "claude", "fake", "knobs.json");
      writeFileSync(
        knobs,
        JSON.stringify({
          linkEnds: "Remote Control stopped: the app is signed out of Claude",
        }),
      );
      const down = await link(false);
      must(
        down.cause === "signed-out" &&
          Date.parse(down.since) >= Date.parse(up.since),
        `up ${JSON.stringify(up)}, then down ${JSON.stringify(down)}`,
      );
      writeFileSync(knobs, "{}");
      const back = await link(true);
      must(
        back.cause === undefined &&
          Date.parse(back.since) >= Date.parse(down.since),
        `down ${JSON.stringify(down)}, then back ${JSON.stringify(back)}`,
      );
      await ok("POST", `${path}/${s.id}/cancel`, person.token);
      await until("its end", 120, async () =>
        (await ok<Sessions>("GET", path, person.token)).sessions[0]?.state ===
        "ended"
          ? true
          : undefined,
      );
    },
  );

  // The files are written here as Claude Code writes them; its stand-in has no subagents.
  await check(
    "what its subagents did: each opens from its call once it has finished, again when it's sent on, and cut off at the stop",
    async () => {
      const other = await ok<{ login: string }>(
        "POST",
        "/api/v3/user/agents",
        person.token,
        { name: `helped-${R}` },
      );
      const at = join(home, "agents", other.login);
      mkdirSync(at, { recursive: true });
      writeFileSync(join(at, ".fake-claude.json"), '{"stayAlive": true}');
      const path = `/api/v3/users/${other.login}/sessions`;
      const s = await ok<Session>("POST", path, person.token, {
        runner: runner.id,
        message: "Have two look.",
      });
      const native = await until("its conversation", 120, async () => {
        const v = await ok<Sessions>("GET", path, person.token);
        return v.sessions[0]?.native_id ?? undefined;
      });
      const projects = join(home, "claude", "projects");
      const beside = await until("its file", 60, () => {
        const found = readdirSync(projects, {
          recursive: true,
          encoding: "utf8",
        });
        const file = found.find((f) => f.endsWith(`${native}.jsonl`));
        return Promise.resolve(
          file === undefined
            ? undefined
            : join(projects, file.replace(/\.jsonl$/, ""), "subagents"),
        );
      });
      mkdirSync(beside, { recursive: true });
      const says = (type: string, text: string): string =>
        `${JSON.stringify({
          type,
          isSidechain: true,
          timestamp: new Date().toISOString(),
          message: { role: type, content: [{ type: "text", text }] },
        })}\n`;
      const write = (id: string, text: string, finished: boolean): void => {
        const file = join(beside, `agent-${id}`);
        appendFileSync(`${file}.jsonl`, text);
        writeFileSync(
          `${file}.meta.json`,
          JSON.stringify({ toolUseId: `toolu_${id}`, finished }),
        );
      };
      const did = (id: string) =>
        call(
          "GET",
          `${path}/${s.id}/transcript/subagents/toolu_${id}`,
          person.token,
        );
      const kept = (id: string, words: string) =>
        until(`${id}: ${words}`, 60, async () => {
          const a = await did(id);
          return a.status === 200 && a.text.includes(words)
            ? { state: a.headers.get("x-githost-subagent-state"), text: a.text }
            : undefined;
        });
      write("one", says("user", "Look at the tides."), true);
      write("two", says("user", "Look at the quays."), false);
      write("one", says("assistant", "They're rounded."), true);
      const one = await kept("one", "They're rounded.");
      must(
        one.state === "finished" && one.text.includes("Look at the tides."),
        JSON.stringify(one),
      );
      const early = await did("two");
      must(early.status === 404, `one at work → ${early.status}`);
      write("one", says("user", "Why?"), true);
      write("one", says("assistant", "The paper had no room."), true);
      const again = await kept("one", "The paper had no room.");
      must(
        again.state === "finished" && again.text.includes("They're rounded."),
        JSON.stringify(again),
      );
      await ok("POST", `${path}/${s.id}/cancel`, person.token);
      const two = await kept("two", "Look at the quays.");
      must(two.state === "cut-off", JSON.stringify(two));
      const stranger = await call(
        "GET",
        `${path}/${s.id}/transcript/subagents/toolu_one`,
        "none",
      );
      must(
        stranger.status === 401 || stranger.status === 404,
        `with no credential → ${stranger.status}`,
      );
      await until("its end", 120, async () =>
        (await ok<Sessions>("GET", path, person.token)).sessions[0]?.state ===
        "ended"
          ? true
          : undefined,
      );
    },
  );

  await check("the transcript is closed at the end", async () => {
    const t = await until("complete", 30, async () => {
      const r = await transcript();
      return r.headers.get("x-githost-transcript-complete") === "true"
        ? r
        : undefined;
    });
    must(
      t.text.includes("done for now"),
      "the transcript is missing the session's lines",
    );
  });

  await check(
    "the session heard who started it, and githostd cloned the repository the start named",
    async () => {
      const t = await transcript();
      must(
        t.text.includes(`From ${person.name}, who started you`),
        "the prompt doesn't name the starter",
      );
      const sh = t.text.split("\n").find((l) => l.includes("git clone"));
      must(
        sh !== undefined && sh.includes('"status":0'),
        `the clone step: ${String(sh)}`,
      );
      must(
        readFileSync(join(folder, dir, ".git", "config"), "utf8").includes(
          `/${repo.full_name}`,
        ),
        "no clone in the folder",
      );
    },
  );

  await check(
    "started again after the stop: it resumes the same conversation, with its memory",
    async () => {
      const old = (await state()).sessions.find((x) => x.id === session);
      const native = old?.native_id ?? "";
      must(native !== "", "the stopped session has no native id");
      const s2 = await ok<Session>("POST", sessionsPath, person.token, {
        runner: runner.id,
        repos: [repo.full_name],
        message: "What did you do last time?",
      });
      must(
        s2.resumes === session,
        `resumes ${String(s2.resumes)}, not ${session}`,
      );
      const r = await until("the runner's answer", 120, async () => {
        const x = (await state()).sessions.find((y) => y.id === s2.id);
        return typeof x?.resumed === "boolean" ? x : undefined;
      });
      must(r.resumed === true, `started fresh: ${String(r.fresh_why)}`);
      must(
        r.native_id === native,
        `native ${String(r.native_id)}, not ${native}`,
      );
      // Its transcript on githost starts at the resume: the new prompt, not the old lines.
      const t = await until("its transcript", 60, async () => {
        const a = await readTranscript(
          `${sessionsPath}/${s2.id}/transcript?offset=0`,
        );
        return a.text.includes("done for now") ? a : undefined;
      });
      must(
        t.text.includes("You were stopped, and you're started again") &&
          t.text.includes(`From ${person.name}, who started you again`),
        `the resume's prompt: ${t.text.slice(0, 400)}`,
      );
      must(
        !t.text.includes("Push a topic branch."),
        "the stopped session's lines were sent again",
      );
      // Its memory: the conversation it continues holds the first session's words.
      const projects = join(home, "claude", "projects");
      const convo = readdirSync(projects, { recursive: true })
        .map(String)
        .find((f) => f.endsWith(`${native}.jsonl`));
      must(convo !== undefined, "no conversation file");
      const text = readFileSync(join(projects, convo ?? ""), "utf8");
      must(
        text.includes("Push a topic branch.") &&
          text.includes("who started you again"),
        "the conversation didn't continue",
      );
      // Stop it again: a second ended branch.
      const st = await call(
        "POST",
        `${sessionsPath}/${s2.id}/cancel`,
        person.token,
      );
      must(st.status === 202, `stop → ${st.status} ${st.text}`);
      await until("ended", 120, async () => {
        const x = (await state()).sessions.find((y) => y.id === s2.id);
        return x?.state === "ended" ? true : undefined;
      });
    },
  );

  await check(
    "retire: the agent's folder stays on its person's computer, and the record says so",
    async () => {
      const r = await call(
        "POST",
        `/api/v3/users/${agent.login}/retire`,
        person.token,
      );
      must(r.status >= 200 && r.status < 300, `retire → ${r.status} ${r.text}`);
      await until("the record of it", 90, async () =>
        readFileSync(join(home, "records.jsonl"), "utf8").includes(
          "for its person to delete",
        )
          ? true
          : undefined,
      );
      readFileSync(join(folder, ".fake-claude.json"));
    },
  );

  // Its role has to last until its session is over: the push that saves its work needs it (githost#780).
  await check(
    "retired while it works: what it hadn't pushed is on its ended branch, in a private repository and in a public one, and then it has no role in either",
    async () => {
      const two: readonly Repo[] = [
        await ok<Repo>("POST", "/api/v3/user/repos", person.token, {
          name: `kept-private-${R}`,
          private: true,
          auto_init: true,
        }),
        await ok<Repo>("POST", "/api/v3/user/repos", person.token, {
          name: `kept-public-${R}`,
          private: false,
          auto_init: true,
        }),
      ];
      const { login } = await ok<{ login: string }>(
        "POST",
        "/api/v3/user/agents",
        person.token,
        {
          name: `leaver-${R}`,
          repositories: two.map((x) => x.full_name),
          role: "write",
        },
      );
      const its = join(home, "agents", login);
      mkdirSync(its, { recursive: true });
      const names = two.map((x) => x.full_name.split("/")[1] ?? "");
      writeFileSync(
        join(its, ".fake-claude.json"),
        JSON.stringify({
          sh: [
            ...names.flatMap((name, i) => [
              `[ -d ${name} ] || git clone -q ${BASE}/${two[i]?.full_name ?? ""}.git ${name}`,
              `echo not pushed > ${name}/unsaved.txt`,
            ]),
            "echo ready > ready.txt",
          ],
          busyMs: 600_000,
          leave: ["sleep", "600"],
          idleMs: 600_000,
        }),
      );
      const path = `/api/v3/users/${login}/sessions`;
      const { id } = await ok<Session>("POST", path, person.token, {
        runner: runner.id,
        repos: two.map((x) => x.full_name),
        message: "Work on both.",
      });
      await until("its files", 120, async () =>
        existsSync(join(its, "ready.txt")) ? true : undefined,
      );
      const now = async (): Promise<Session | undefined> =>
        (await ok<Sessions>("GET", path, person.token)).sessions.find(
          (x) => x.id === id,
        );
      must((await now())?.state === "running", "not running when it's retired");
      const r = await call(
        "POST",
        `/api/v3/users/${login}/retire`,
        person.token,
      );
      must(r.status >= 200 && r.status < 300, `retire → ${r.status} ${r.text}`);
      await until("ended", 120, async () =>
        (await now())?.state === "ended" ? true : undefined,
      );
      const said = JSON.stringify(await now());
      for (const one of two) {
        // Through REST: git signs in to a public repository only when asked to, and one that hasn't isn't
        // listed its ended/ branches.
        const refs = await ok<{ ref: string }[]>(
          "GET",
          `/api/v3/repos/${one.full_name}/git/matching-refs/heads/ended/${login}/`,
          person.token,
        );
        const ref = refs[0]?.ref ?? "";
        must(ref !== "", `no ended branch in ${one.full_name}: ${said}`);
        const file = await ok<{ content: string }>(
          "GET",
          `/api/v3/repos/${one.full_name}/contents/unsaved.txt?ref=${encodeURIComponent(ref.replace("refs/heads/", ""))}`,
          person.token,
        );
        const text = Buffer.from(file.content, "base64").toString();
        must(
          text.trim() === "not pushed",
          `unsaved.txt on ${ref} of ${one.full_name}: ${text}`,
        );
        await until(`no role in ${one.full_name}`, 60, async () => {
          const people = await ok<{ login: string }[]>(
            "GET",
            `/api/v3/repos/${one.full_name}/collaborators`,
            person.token,
          );
          return people.some((x) => x.login === login) ? undefined : true;
        });
      }
    },
  );

  await check(
    "never begins: tried again, then its page says so and its person hears once, and a start and a message each give it its first words",
    async () => {
      const words = "Water the ferns.";
      const told = "hasn't answered since it was last started";
      const made: string[] = [];
      /** A notice that didn't come: the check fails for it once the rest of it has run. */
      const unheard: string[] = [];
      const tryOne = async (
        name: string,
        budget: { readonly budget_usd?: number },
        bringBack: (login: string, id: string) => Promise<unknown>,
      ): Promise<void> => {
        const { login } = await ok<{ login: string }>(
          "POST",
          "/api/v3/user/agents",
          person.token,
          {
            name: `${name}-${R}`,
            repositories: [repo.full_name],
            role: "read",
            ...budget,
          },
        );
        made.push(login);
        const its = join(home, "agents", login);
        mkdirSync(its, { recursive: true });
        // Started twice, it's listed as busy and writes nothing; the third time, it answers.
        writeFileSync(
          join(its, ".fake-claude.json"),
          JSON.stringify({ silent: { launches: 2, status: "busy" } }),
        );
        const path = `/api/v3/users/${login}/sessions`;
        const { id } = await ok<Session>("POST", path, person.token, {
          runner: runner.id,
          message: words,
        });
        interface Seen extends Session {
          readonly ending: { cause: string; why: string; next: string } | null;
        }
        const seen = async (): Promise<Seen | undefined> =>
          (
            await ok<{ sessions: Seen[] }>("GET", path, person.token)
          ).sessions.find((x) => x.id === id);
        const said = await until(`${name} said to be silent`, 240, async () => {
          const x = await seen();
          return x?.ending != null ? x : undefined;
        });
        must(
          said.state === "asleep" && said.ending?.cause === "unanswered",
          `${name} is ${said.state}: ${JSON.stringify(said.ending)}`,
        );
        const page = await fetch(new URL(`/agents/${login}`, BASE), {
          headers: { cookie: `githost_session=${webSession}` },
          redirect: "manual",
        });
        const html = (await page.text()).replaceAll("&#39;", "'");
        must(page.status === 200, `${name}'s page → ${page.status}`);
        must(
          html.includes("Didn't answer after its last start."),
          `${name}'s page doesn't say it: ${/<p class="on-why[^]{0,200}/.exec(html)?.[0] ?? "no reason there"}`,
        );
        must(
          /name="action" value="wake"/.test(html),
          `${name}'s page doesn't offer to wake it`,
        );
        const notices = async (): Promise<string[]> =>
          // As its person reads them, signed in: a token narrowed to repositories leaves out
          // what's about their account, as this is.
          (
            await ok<{ subject: { title: string } }[]>(
              "GET",
              "/api/v3/user/notices?all=true",
              webSession,
            )
          )
            .map((n) => n.subject.title)
            .filter((t) => t.includes(login));
        const notice = await until(`the notice about ${name}`, 60, async () =>
          (await notices()).find((t) => t.includes(told)),
        ).catch(async (e: unknown) => {
          // What the person was told instead.
          const all = await ok<{ subject: { title: string } }[]>(
            "GET",
            "/api/v3/user/notices?all=true",
            webSession,
          );
          // The check fails, and goes on: bringing it back is the runner's part, and is seen either way.
          unheard.push(
            `${String(e)}; the person's notices: ${JSON.stringify(all.map((n) => n.subject.title))}`,
          );
          return undefined;
        });
        console.log(
          `     ${name}: ${JSON.stringify(said.ending)}\n     notice: ${notice}`,
        );
        await bringBack(login, id);
        const text = await until(`${name}'s answer`, 120, async () => {
          const t = await readTranscript(`${path}/${id}/transcript?offset=0`);
          return t.status === 200 && t.text.includes("done for now")
            ? t.text
            : undefined;
        }).catch(async (e: unknown) => {
          // How it stands on githost, and what this computer did with it, to say why it didn't answer.
          const now = await seen();
          const did = readFileSync(join(home, "records.jsonl"), "utf8")
            .split("\n")
            .filter((l) => l.includes(id) || l.includes(login))
            .slice(-15);
          throw new Error(
            `${String(e)}; githost has it ${now?.state ?? "gone"} ${JSON.stringify(now?.ending ?? null)}; the computer's records: ${JSON.stringify(did)}`,
          );
        });
        must(text.includes(words), `${name} never got its first words`);
        // The same line, which says now that it's over (githost#821).
        await until(`${name}'s line, settled`, 60, async () => {
          const after = await notices();
          must(after.length === 1, `${name}: told ${JSON.stringify(after)}`);
          return after[0] === `${login} is back at work` ? true : undefined;
        });
      };
      const both = await Promise.allSettled([
        // By the page's own button, as its person presses it.
        tryOne("started", {}, async (login, id) => {
          const r = await fetch(
            new URL(`/agents/${login}?tab=sessions`, BASE),
            {
              method: "POST",
              redirect: "manual",
              headers: {
                cookie: `githost_session=${webSession}`,
                origin: BASE,
                "content-type": "application/x-www-form-urlencoded",
              },
              body: new URLSearchParams({ action: "wake", session: id }),
            },
          );
          await r.body?.cancel();
          const to = r.headers.get("location") ?? "";
          must(
            r.status === 303 && to.includes("done="),
            `the page's Wake → ${String(r.status)} ${to}`,
          );
        }),
        // With a budget, as an agent a program starts has.
        tryOne("messaged", { budget_usd: 5 }, (login) =>
          ok("POST", `/api/v3/users/${login}/messages`, person.token, {
            text: "Are you there?",
          }),
        ),
      ]);
      const wrong = [
        ...both.flatMap((r) =>
          r.status === "rejected" ? [String(r.reason)] : [],
        ),
        ...unheard,
      ];
      // Said now, in case what follows fails too.
      for (const w of wrong) console.log(`     ${w}`);
      // Retired whatever came of it: asleep, they hold the computer's places, which the next checks need.
      for (const login of made)
        await ok("POST", `/api/v3/users/${login}/retire`, person.token);
      // Their folders stay, as above, so each one's record says when it's done.
      await until("each retirement's record", 90, async () => {
        const kept = readFileSync(join(home, "records.jsonl"), "utf8")
          .split("\n")
          .filter((l) => l.includes("for its person to delete"));
        return made.every((login) => {
          const name = login.slice(login.lastIndexOf("/") + 1);
          return kept.some((l) => l.includes(name));
        })
          ? true
          : undefined;
      }).catch((e: unknown) => {
        // What this computer did with each instead: how its retirement ended is in no other place.
        const lines = readFileSync(join(home, "records.jsonl"), "utf8").split(
          "\n",
        );
        const did = made.map((login) =>
          lines.filter((l) => l.includes(login)).slice(-8),
        );
        throw new Error(
          `${String(e)}; the computer's records: ${JSON.stringify(did)}`,
        );
      });
      must(wrong.length === 0, wrong.join("; "));
    },
  );

  await check(
    "silent death: githostd killed without a word, githost sees the computer gone (failed), with no heartbeat",
    async () => {
      const pid = current.pid;
      if (pid === undefined) throw new Error("githostd has no pid");
      process.kill(-pid, "SIGKILL");
      await until("failed", 60, async () => {
        const v = await runnerView();
        return !v.online && v.left_how === "failed" ? true : undefined;
      });
    },
  );

  await check("started again, githostd is back online", async () => {
    current = startGithostd();
    await until("back online", 60, async () =>
      (await runnerView()).online ? true : undefined,
    );
  });

  await check(
    "versions: the page says what runs, and an upgrade where it was run from is taken up once",
    async () => {
      const said = (await computerPage()).replace(/<[^>]*>/g, " ");
      must(
        /githost-runner\s+\d+\.\d+\.\d+/.test(said) &&
          /Claude Code\s+2\.1\.348/.test(said),
        `the page doesn't say the versions: ${grep(said, "Claude Code")}`,
      );
      // Its keepalive, which is when it reads what's installed, made short, and started again with it.
      const cfgNow = JSON.parse(
        readFileSync(join(home, "config.json"), "utf8"),
      ) as Record<string, unknown>;
      writeFileSync(
        join(home, "config.json"),
        JSON.stringify({ ...cfgNow, report_secs: 10 }, null, 2),
      );
      const pid = must1(current.pid, "githostd has no pid");
      process.kill(pid, "SIGTERM");
      await until("it stops", 60, async () =>
        current.exitCode !== null ? true : undefined,
      );
      current = startGithostd();
      await until("back online", 60, async () =>
        (await runnerView()).online ? true : undefined,
      );
      // An upgrade that says it's 9.9.9 and runs as the same program: it's taken up once, by the same
      // process. The one that goes says 9.9.9 is installed, and the page shows it until the one that
      // comes reports for itself: that waits, long enough to be looked at.
      const lying = join(tmp, "bin", "lying");
      writeFileSync(
        lying,
        `#!/bin/sh\n[ "$1" = --version ] && { echo 'githost-runner 9.9.9'; exit 0; }\nsleep 10\nexec '${githostd}' "$@"\n`,
        { mode: 0o755 },
      );
      const swap = (to: string): void => {
        const next = `${ranAs}.next`;
        symlinkSync(to, next);
        renameSync(next, ranAs);
      };
      swap(lying);
      const upgraded = (): number =>
        readFileSync(join(home, "records.jsonl"), "utf8")
          .split("\n")
          .filter((l) => l.includes('"stopped":"upgraded"')).length;
      await until("it goes on as what's installed", 90, async () =>
        upgraded() === 1 ? true : undefined,
      );
      await until("the page says 9.9.9 is installed", 90, async () =>
        (await computerPage()).includes(
          "githost-runner 9.9.9 is installed on this computer",
        )
          ? true
          : undefined,
      );
      must(current.exitCode === null, "githostd ended as it switched");
      await until("online after it", 60, async () =>
        (await runnerView()).online ? true : undefined,
      );
      // Several keepalives on, it hasn't tried again.
      await sleep(35_000);
      must(upgraded() === 1, `it switched ${upgraded()} times`);
      // Put back: what's installed is what runs, and the page no longer says otherwise.
      swap(githostd);
      await until("the notice gone from the page", 90, async () =>
        (await computerPage()).includes("is installed on this computer")
          ? undefined
          : true,
      );
    },
  );

  await check(
    "an update: the page says which it was and who asked, from what githostd reports of it",
    async () => {
      const page = async (): Promise<string> =>
        (await computerPage()).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
      // As githostd leaves it once it has updated, and says it in every report since (LAST_UPDATE, runner.rs).
      const updated = (update: Record<string, unknown>): void =>
        writeFileSync(join(home, "last-update.json"), JSON.stringify(update));
      const at = Date.now();
      updated({ at, from: "0.0.1", to: "0.0.2" });
      await until("the one asked for", 60, async () =>
        (await page()).includes("0.0.1 to 0.0.2 from here") ? true : undefined,
      );
      updated({ at: at + 1, from: "0.0.2", to: "0.0.3", by_itself: true });
      await until("the one it made by itself", 60, async () =>
        (await page()).includes("0.0.2 to 0.0.3 by itself") ? true : undefined,
      );
    },
  );

  // `githostd leave`, last, since it takes the computer off. A second agent, since the first is
  // retired, with a session at work and something not committed in its folder.
  const made2 = await ok<{ login: string }>(
    "POST",
    "/api/v3/user/agents",
    person.token,
    {
      name: `second-${R}`,
      display_name: "Second",
    },
  );
  await ok(
    "PUT",
    `/api/v3/repos/${repo.full_name}/collaborators/${encodeURIComponent(made2.login)}`,
    person.token,
    { permission: "push", refs: ["refs/heads/second"] },
  );
  const second: Agent = { login: made2.login };
  // The first agent is retired by now, and its token with it: the person reads the repository.
  const owner: Agent = { login: person.name, token: person.token };
  const secondPath = `/api/v3/users/${second.login}/sessions`;
  const secondFolder = join(home, "agents", second.login);
  mkdirSync(secondFolder, { recursive: true });
  writeFileSync(
    join(secondFolder, ".fake-claude.json"),
    JSON.stringify({
      sh: [
        `[ -d ${dir} ] || git clone -q ${url} ${dir}`,
        `echo left behind > ${dir}/unsaved.txt`,
      ],
      leave: ["sleep", "600"],
      idleMs: 600_000,
    }),
  );
  const leaveEnv = {
    ...process.env,
    CLAUDE_CONFIG_DIR: join(home, "claude"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  // Not spawnSync: beside a running githostd it waits a minute, and a walk that hears nothing for that long goes on to
  // use a connection githost has closed meanwhile.
  const leave = async (
    ...more: string[]
  ): Promise<{ status: number | null; stdout: string; stderr: string }> => {
    const c = spawn(githostd, ["leave", "--home", home, ...more], {
      env: leaveEnv,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 180_000,
    });
    let stdout = "";
    let stderr = "";
    c.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    c.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    const status = await new Promise<number | null>((done, failed) => {
      c.on("close", done);
      c.on("error", failed);
    });
    return { status, stdout, stderr };
  };
  let secondSession = "";
  let neverRun = "";

  await check(
    "a start stopped while the computer is off: it ends at once, and waits for nothing",
    async () => {
      await stopGroup(current);
      // Its owner's account hears a moment after its socket closes or opens, and a start asks the account.
      await until("offline", 30, async () =>
        (await listedOnline()) === false ? true : undefined,
      );
      const s = await ok<Session & { waits: string | null }>(
        "POST",
        secondPath,
        person.token,
        {
          runner: runner.id,
          repos: [repo.full_name],
          message: "Never to be run.",
        },
      );
      neverRun = s.id;
      must(s.waits !== null, "a start on a computer that's off doesn't wait");
      const r = await call(
        "POST",
        `${secondPath}/${neverRun}/cancel`,
        person.token,
      );
      must(r.status === 202, `stop → ${r.status} ${r.text}`);
      await until("ended with the computer off", 30, async () =>
        (await ok<Sessions>("GET", secondPath, person.token)).sessions.find(
          (x) => x.id === neverRun,
        )?.state === "ended"
          ? true
          : undefined,
      );
      current = startGithostd();
      await until("back online", 60, async () =>
        (await listedOnline()) === true ? true : undefined,
      );
    },
  );

  await check(
    "where it runs: an agent nobody chose for has its person's computer, says what it lacks for githost, and changes back",
    async () => {
      // A person chooses on the agent's page, signed in: a token can't (auth's sign-in-required).
      const choose = async (where: string): Promise<string> => {
        const r = await fetch(new URL(`/agents/${second.login}`, BASE), {
          method: "POST",
          redirect: "manual",
          headers: {
            cookie: `githost_session=${webSession}`,
            origin: BASE,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({ action: "where", where }),
        });
        await r.body?.cancel();
        return `${String(r.status)} ${r.headers.get("location") ?? ""}`;
      };
      const page = async (): Promise<string> =>
        (
          await fetch(new URL(`/agents/${second.login}?tab=sessions`, BASE), {
            headers: { cookie: `githost_session=${webSession}` },
          })
        ).text();
      must(
        (await page()).includes("Its next start is on "),
        "its page doesn't say where its next start is",
      );
      const cloud = await choose("githost");
      must(cloud.includes("Saved"), `choosing githost: ${cloud}`);
      // No Claude credential is kept here, so a start on githost waits, and is never sent to the computer.
      const waiting = await ok<{ id: string | null; state: string }>(
        "POST",
        secondPath,
        person.token,
        { repos: [repo.full_name], message: "Leave something behind." },
      );
      must(
        waiting.id === null && waiting.state === "waiting",
        `a start on githost with no credential: ${JSON.stringify(waiting)}`,
      );
      const back = await choose("computer-or-githost");
      must(back.includes("Saved"), `choosing both: ${back}`);
    },
  );

  await check(
    "leave: refused while githostd runs with the same folder, and nothing changes",
    async () => {
      // The start that waited is made by itself, since the computer may run it again: it's on and has room.
      const s = await until("the start that waited", 60, async () =>
        (await ok<Sessions>("GET", secondPath, person.token)).sessions.find(
          (x) => x.runner === runner.id && x.state !== "ended",
        ),
      );
      secondSession = s.id;
      await until("running", 120, async () =>
        (await ok<Sessions>("GET", secondPath, person.token)).sessions[0]
          ?.state === "running"
          ? true
          : undefined,
      );
      await until("its file", 60, async () => {
        try {
          return readFileSync(
            join(secondFolder, dir, "unsaved.txt"),
            "utf8",
          ) !== ""
            ? true
            : undefined;
        } catch {
          return undefined;
        }
      });
      // Jobs go in order, so the start stopped before this one would have run by now.
      const stopped = (
        await ok<Sessions>("GET", secondPath, person.token)
      ).sessions.find((x) => x.id === neverRun);
      must(
        stopped?.state === "ended" &&
          stopped.native_id === null &&
          !readFileSync(join(home, "records.jsonl"), "utf8").includes(neverRun),
        `the start stopped while the computer was off ran: ${JSON.stringify(stopped)}`,
      );
      const r = await leave();
      must(
        r.status === 2 &&
          r.stderr.includes("githost-runner is still running with"),
        `leave beside a running githostd: ${String(r.status)} ${r.stderr}`,
      );
      must(
        (await runnerView()).online,
        "the computer went offline after a refused leave",
      );
    },
  );

  await check(
    "offline: githostd stopped, and its owner's list says so at once, though it called a moment ago",
    async () => {
      await stopGroup(current);
      await until("offline in the list", 15, async () =>
        (await listedOnline()) === false ? true : undefined,
      );
    },
  );

  await check(
    "leave: the session ended with its work saved, the computer removed itself, and what githostd put here is gone",
    async () => {
      const r = await leave();
      must(
        r.status === 0 && r.stdout.includes(`took this computer off ${BASE}`),
        `leave: ${String(r.status)}\n${r.stdout}\n${r.stderr}`,
      );
      must(
        r.stdout.includes(`ended ${second.login}'s session, and saved`),
        `leave didn't say it saved the work: ${r.stdout}`,
      );
      // githost: the session ended, saying why.
      const ended = (
        await ok<Sessions>("GET", secondPath, person.token)
      ).sessions.find((x) => x.id === secondSession);
      must(
        ended?.state === "ended" &&
          (ended.ended_why ?? "").includes("its computer left githost"),
        `the session: ${JSON.stringify(ended)}`,
      );
      // Its work, on its ended branch.
      const refs = git(
        tmp,
        "ls-remote",
        authed(url, owner),
        `refs/heads/ended/${second.login}/*`,
      );
      const ref = refs.split(/\s+/)[1] ?? "";
      must(ref !== "", "no ended branch for the second agent");
      const look = join(tmp, "check-leave");
      git(tmp, "clone", "-q", authed(url, owner), look);
      git(look, "fetch", "-q", "origin", `${ref}:refs/e2e/left`);
      must(
        git(look, "show", "refs/e2e/left:unsaved.txt") === "left behind",
        "unsaved.txt isn't on the ended branch",
      );
      // The computer: removed, by itself, and its credential refused.
      const list = await ok<{
        runners: Runner[];
        removed: { id: string; removed_by: string }[];
      }>("GET", "/api/v3/user/runners", person.token);
      must(
        !list.runners.some((x) => x.id === runner.id),
        "the computer is still listed",
      );
      must(
        list.removed.some((x) => x.id === runner.id && x.removed_by === "self"),
        `not removed by itself: ${JSON.stringify(list.removed)}`,
      );
      const view = await call("GET", "/api/runner", runnerToken);
      must(view.status === 401, `its credential → ${view.status}`);
      const sock = await upgrade(BASE, runnerToken);
      must(sock !== 101, "its socket opened after it left");
      // Nothing more is handed to it: a start on it is refused.
      const again = await call("POST", secondPath, person.token, {
        runner: runner.id,
        message: "Again.",
      });
      must(
        again.status >= 400 && again.status < 500,
        `a start on the removed computer → ${again.status} ${again.text}`,
      );
      // What githostd put here: its credential and settings, and Claude Code's trust of the folder.
      for (const f of ["runner-token", "config.json", "state.json"]) {
        let there = true;
        try {
          readFileSync(join(home, f));
        } catch {
          there = false;
        }
        must(!there, `${f} is still there`);
      }
      const claude = JSON.parse(
        readFileSync(join(home, "claude", ".claude.json"), "utf8"),
      ) as { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> };
      must(
        !Object.values(claude.projects ?? {}).some(
          (p) => p.hasTrustDialogAccepted === true,
        ),
        "Claude Code still trusts the agents' folder",
      );
      // The agents' folders stay, and it says where.
      must(
        readFileSync(join(secondFolder, dir, "unsaved.txt"), "utf8").includes(
          "left behind",
        ) && r.stdout.includes("The agents' folders are still in"),
        "the agent's folder, or where it is, wasn't kept",
      );
      const twice = await leave();
      must(
        twice.status === 2 &&
          twice.stderr.includes("hasn't joined a githost yet"),
        `leave again: ${String(twice.status)} ${twice.stderr}`,
      );
    },
  );

  // The other way off: the person removes the computer on githost while an agent is at work there. The
  // same folder joins again as a new computer, githostd having taken its own things off it.
  await check(
    "removed on githost while an agent works: its session ends there at once, no push of its lands, and githost-runner stops it here by itself",
    async () => {
      const again = await joinComputer(BASE, {
        session: webSession,
        name: `again-${R}`,
        capacity: 2,
      });
      writeRunnerHome(home, {
        host: BASE,
        token: again.token,
        account: again.account,
        capacity: 2,
      });
      writeFileSync(
        join(home, "config.json"),
        JSON.stringify(
          {
            ...(JSON.parse(
              readFileSync(join(home, "config.json"), "utf8"),
            ) as Record<string, unknown>),
            ...ours,
          },
          null,
          2,
        ),
      );
      // As join does: leave took it back.
      trust();
      const { runners: now } = await ok<{
        runners: (Runner & { name: string })[];
      }>("GET", "/api/v3/user/runners", person.token);
      const rejoined = must1(
        now.find((x) => x.name === `again-${R}`),
        "the computer that joined again isn't listed",
      );
      // At work until it's told to go on, then it pushes, as an agent in the middle of its turn would.
      const inFolder = (name: string): string | undefined => {
        try {
          return readFileSync(join(secondFolder, name), "utf8").trim();
        } catch {
          return undefined;
        }
      };
      writeFileSync(
        join(secondFolder, ".fake-claude.json"),
        JSON.stringify({
          sh: [
            `echo $PPID > claude.pid`,
            `cd ${dir} && git checkout -qB second && echo late > late.txt && git add late.txt && git commit -qm late`,
            `touch ready; n=0; while [ ! -f go ] && [ $n -lt 600 ]; do sleep 0.2; n=$((n+1)); done`,
            `cd ${dir} && { git push origin second > ../push.out 2>&1; echo $? > ../push.code; }`,
          ],
          leave: ["sleep", "600"],
          idleMs: 600_000,
        }),
      );
      const proc = startGithostd();
      current = proc;
      const s = await ok<Session>("POST", secondPath, person.token, {
        runner: rejoined.id,
        repos: [repo.full_name],
        message: "Push when you're told to.",
      });
      await until("at work", 120, async () => inFolder("ready"));
      const pid = Number(inFolder("claude.pid"));
      const alive = (): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      must(pid > 0 && alive(), `the agent's process: ${String(pid)}`);

      const at = Date.now();
      await ok("DELETE", `/api/v3/user/runners/${rejoined.id}`, person.token);
      type Ended = Session & {
        ending: { cause: string; why: string } | null;
      };
      const ended = await until(
        "its session ended on githost",
        30,
        async () => {
          const all = await ok<{ sessions: Ended[] }>(
            "GET",
            secondPath,
            person.token,
          );
          const mine = all.sessions.find((x) => x.id === s.id);
          return mine?.state === "ended" ? mine : undefined;
        },
      );
      console.log(`    ended on githost ${String(Date.now() - at)} ms after`);
      must(
        ended.ending?.cause === "computer-removed" &&
          ended.ending.why === "its computer was removed",
        `its ending: ${JSON.stringify(ended.ending)}`,
      );
      // It's told to push. githost-runner may stop it before it tries, and a push it tries is refused.
      writeFileSync(join(secondFolder, "go"), "");
      // githost refuses the computer's credential from then on, so githost-runner stops the agent
      // itself, keeps its folder, and goes: it exits cleanly, so its service doesn't start it again.
      await until("its process gone", 90, async () =>
        alive() ? undefined : true,
      );
      console.log(`    stopped here ${String(Date.now() - at)} ms after`);
      const pushed = inFolder("push.code");
      console.log(
        `    its push: ${pushed === undefined ? "stopped before it ended" : `exit ${pushed}`}`,
      );
      must(
        pushed !== "0" &&
          git(tmp, "ls-remote", authed(url, owner), "refs/heads/second") === "",
        `its push after the removal: ${String(inFolder("push.out"))}`,
      );
      const exited = await until("githost-runner gone", 30, async () =>
        proc.exitCode === null ? undefined : proc.exitCode,
      );
      must(exited === 0, `githost-runner's exit: ${String(exited)}`);
      must(
        inFolder(join(dir, "late.txt")) === "late",
        "its folder wasn't kept",
      );
    },
  );

  await check(
    "join with a code, at a terminal: the person says yes there and on the page, and the computer is on githost",
    async () => {
      // A second computer, joined by the program itself as a person does it: it has to be asked at a
      // terminal, so it runs under `script`. Claude Code is a stand-in that says its version.
      const second = mkdtempSync(join(shortBase, "gj-"));
      writeFileSync(
        join(stand, "claude"),
        "#!/bin/sh\necho '2.9999.0 (Claude Code)'\n",
        { mode: 0o755 },
      );
      mkdirSync(join(second, "claude"), { recursive: true });
      writeFileSync(
        join(second, "claude", ".claude.json"),
        '{"numStartups": 1}',
      );
      const page = await makeCode(BASE, { session: webSession });
      must(
        page.command === `githost-runner join --host ${BASE} ${page.code}`,
        `the page's command: ${page.command}`,
      );
      const args = ["join", page.code, "--host", BASE, "--home", second];
      // A Mac's script refuses a socket for its input, which is what this gets; a shell's pipe it takes.
      const c =
        process.platform === "darwin"
          ? spawn(
              "sh",
              ["-c", 'cat | script -q /dev/null "$0" "$@"', githostd, ...args],
              {
                env: joinEnv(second),
              },
            )
          : spawn(
              "script",
              // `exec`: a plain sh would stay above it, and end with Ctrl-C's 130 whatever it said.
              ["-qec", ["exec", githostd, ...args].join(" "), "/dev/null"],
              {
                env: joinEnv(second),
              },
            );
      let shown = "";
      let asked = 0;
      let words = "";
      let stopped = false;
      c.stdout.on("data", (d: Buffer) => {
        shown += d.toString().replaceAll("\r", "");
        const questions = shown.split("[y/N]").length - 1;
        // Yes to its one question, whose agents may run here.
        if (questions > asked) {
          if (asked === 0) c.stdin.write("y\n");
          asked = questions;
        }
        // Joined, it goes on running in the terminal, as a person's would, until Ctrl-C. Then the
        // input ends too: a Mac's `cat | script` lasts as long as it does.
        if (!stopped && shown.includes("Standing by for your agents.")) {
          stopped = true;
          setTimeout(() => {
            c.stdin.write("\x03");
            setTimeout(() => c.stdin.end(), 300);
          }, 1000);
        }
        // The words come with the question; the page can add it once githost has the yes.
        if (shown.includes("Waiting for the page"))
          words ||= /three words:\n\n\s+(\S+ \S+ \S+)\n/.exec(shown)?.[1] ?? "";
      });
      c.stderr.on("data", (d: Buffer) => (shown += d.toString()));
      const ended = new Promise<number | null>((done) => c.on("close", done));
      await until("the words in the terminal", 60, async () =>
        words !== "" ? true : undefined,
      );
      must(
        shown.includes("Let agents from ") &&
          shown.includes(" work on this computer"),
        `the question: ${shown}`,
      );
      must(await page.add(words), `the page didn't add it: ${words}`);
      const late = setTimeout(() => c.kill(), 60_000);
      const code = await ended;
      clearTimeout(late);
      must(code === 0, `join ended ${String(code)}: ${shown}`);
      must(shown.includes("This computer is on "), `joined: ${shown}`);
      must(shown.includes("githost-runner stopped."), `stopped: ${shown}`);
      const token = readFileSync(join(second, "runner-token"), "utf8");
      must(!shown.includes(token), "the credential was shown");
      const listed = await ok<{ runners: Runner[] }>(
        "GET",
        "/api/v3/user/runners",
        person.token,
      );
      // The walk's first computer has left by now: this one is the person's only computer.
      must(
        listed.runners.length === 1 && listed.runners[0]?.id !== runner.id,
        `listed: ${JSON.stringify(listed.runners.map((r) => r.id))}`,
      );
      // And it takes itself off again, as anyone's would.
      const off = spawnSync(githostd, ["leave", "--home", second], {
        env: joinEnv(second),
        encoding: "utf8",
      });
      must(
        off.status === 0 && off.stdout.includes("took this computer off"),
        `leave: ${String(off.status)} ${off.stderr}`,
      );
    },
  );

  console.log(
    failed === 0
      ? "all checks passed"
      : `${failed} check(s) failed; logs in ${tmp}`,
  );
}

/** The status a WebSocket upgrade to the runner's socket gets with `token`: 101 when it opens. */
function upgrade(base: string, token: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(new URL("/api/runner/channel", base), {
      headers: {
        authorization: `Bearer ${token}`,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": randomBytes(16).toString("base64"),
        "sec-websocket-version": "13",
      },
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 101);
    });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

/** A proxy to `to` on a port of its own, whose open connections can go silent or be cut. */
async function network(to: number): Promise<{
  readonly port: number;
  /** How many connections it has carried. */
  opened(): number;
  /** Nothing more passes on those open now, and neither end is told. */
  silence(): void;
  /** Those open now end. */
  cut(): void;
}> {
  let count = 0;
  let open: (readonly [Socket, Socket])[] = [];
  const server = createServer((near) => {
    count++;
    const far = connect(to, "127.0.0.1");
    near.pipe(far).pipe(near);
    for (const s of [near, far]) s.on("error", () => undefined);
    open.push([near, far]);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  server.unref();
  return {
    port: (server.address() as AddressInfo).port,
    opened: () => count,
    silence() {
      for (const [near, far] of open) {
        near.unpipe(far);
        far.unpipe(near);
        // Read and dropped, so writes into it go on succeeding, as into a dead connection.
        near.resume();
        far.resume();
      }
      open = [];
    },
    cut() {
      for (const [near, far] of open) {
        near.destroy();
        far.destroy();
      }
      open = [];
    },
  };
}

function must1<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(what);
  return v;
}

function authed(url: string, a: Agent): string {
  // A scoped login has a `/`, which a URL's user part can't hold as is.
  return url.replace(
    "://",
    `://${encodeURIComponent(a.login)}:${encodeURIComponent(a.token ?? "")}@`,
  );
}

function grep(text: string, needle: string): string {
  return text
    .split("\n")
    .filter((l) => l.includes(needle))
    .join("\n")
    .slice(0, 600);
}

try {
  await main();
} catch (e) {
  failed++;
  console.log(
    `FAIL setup: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`,
  );
} finally {
  for (const c of children.reverse()) await stopGroup(c);
  await idp.close();
  reapFakes();
  if (failed === 0) {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  } else {
    console.log(`kept for a look: ${tmp} and ${home}`);
  }
}
process.exitCode = failed === 0 ? 0 : 1;
