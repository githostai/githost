// A walk, not a test: an agent at work on its person's computer when githost-runner dies there (githost#237,
// githost#229). The person chose "a computer, or githost when it's off" for it. githostd is killed with
// SIGKILL and its session's Claude Code goes on, as it does on a real computer. Past the grace, the person is
// told; woken, the agent waits fifteen minutes for its computer, then starts again in githost's own container and says why; and the session left behind
// can't act on the token it still holds, only save its work.
//
//   cargo build -p githostd && docker build -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-computer-gone.ts      (Linux, away.ts)
//
// The computer's sessions are the fake `claude` (crates/githostd/tests/fake-claude.ts), and so is the
// container's, as in walk-wake-refused.ts. About twenty-five minutes: the five-minute grace, then the fifteen it waits.
import {
  type ChildProcess,
  execFileSync,
  spawn,
  spawnSync,
} from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { sealValue } from "../../apps/repo/src/ci/secret-seal.ts";
import { servePort } from "../port.ts";
import { joinComputer, writeRunnerHome } from "../runner/join.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const GITHOSTD =
  process.env["GITHOSTD"] ?? join(ROOT, "target/debug/githost-runner");
const FAKE = join(ROOT, "crates/githostd/tests/fake-claude.ts");
const PERSON = "rhea";
const SHOP = `${PERSON}/shop`;
const COMPUTER = "studio";
/** The grace (link-actor.ts GRACE_MS, five minutes), and the told after it. */
const GONE_SECS = 420;
/** The longest a container may take to start. */
const UP_SECS = 240;
/** How long an agent something woke waits for its computer before it moves (session-ops.ts LOST_WAIT_MS). */
const WAIT_SECS = 15 * 60;
const KEY = "sk-ant-stand-in-" + "w".repeat(40);

const scratch = mkdtempSync(join(tmpdir(), "walk-computer-gone-"));
// githostd's home: short, for its socket's path.
mkdirSync("/tmp/claude", { recursive: true });
const home = mkdtempSync("/tmp/claude/wg-");

// The container's `claude`: the fake, unpacked and run (walk-wake-refused.ts).
const containerClaude = join(scratch, "claude");
writeFileSync(
  containerClaude,
  `#!/bin/sh
export CLAUDE_CONFIG_DIR="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
mkdir -p "$CLAUDE_CONFIG_DIR"
[ -e "$CLAUDE_CONFIG_DIR/.claude.json" ] || ln -s "$HOME/.claude.json" "$CLAUDE_CONFIG_DIR/.claude.json"
f=/tmp/fake-claude.ts
if [ ! -s "$f" ]; then echo ${readFileSync(FAKE).toString("base64")} | base64 -d > "$f.$$" && mv "$f.$$" "$f"; fi
case " $* " in *" --bg "*) [ -e .fake-claude.json ] || echo '{"stayAlive": true}' > .fake-claude.json ;; esac
exec node "$f" "$@"
`,
  { mode: 0o755 },
);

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
    GITHOST_AGENT_CONTAINERS: "1",
    GITHOST_AGENT_KEEP: "1",
    GITHOST_AGENT_CLAUDE: containerClaude,
    GITHOST_AGENT_ENV: "GITHOSTD_IDLE_SECS=900",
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
if (!ready)
  throw new Error("serve exited before ready:\n" + said.slice(-60).join("\n"));

const began = Date.now();
const clock = (): string =>
  `${((Date.now() - began) / 1000).toFixed(0).padStart(4)} s`;
const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));
const field = (v: unknown, ...path: (string | number)[]): unknown =>
  path.reduce<unknown>((o, k) => Reflect.get(Object(o), k), v);

let token = "";
let session = "";
async function call(
  method: string,
  path: string,
  auth: string,
  body?: unknown,
): Promise<{ status: number; json: unknown; text: string }> {
  const res = await fetch(BASE + path, {
    method,
    headers: { Authorization: auth, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text === "" ? null : JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}
async function rest(
  method: string,
  path: string,
  body?: unknown,
  as = "Bearer " + token,
): Promise<unknown> {
  const r = await call(method, "/api/v3" + path, as, body);
  if (r.status >= 300)
    throw new Error(
      `${method} ${path}: ${String(r.status)} ${r.text.slice(0, 400)}`,
    );
  return r.json;
}

/** Seconds until `met`, or null when `secs` passed first. */
async function until(
  secs: number,
  met: () => boolean | Promise<boolean>,
): Promise<number | null> {
  const from = Date.now();
  while (Date.now() - from < secs * 1000) {
    if (await met()) return Math.round((Date.now() - from) / 1000);
    await sleep(2_000);
  }
  return null;
}

const failures: string[] = [];
function check(what: string, ok: boolean, detail: string): void {
  console.log(`${clock()}  ${ok ? "ok  " : "FAIL"}  ${what}: ${detail}`);
  if (!ok) failures.push(what);
}

const containers = (): string[] =>
  execFileSync("docker", ["ps", "-q", "--filter", "name=githost-ac-"], {
    encoding: "utf8",
  })
    .split("\n")
    .filter((s) => s !== "");

/** What the person reads in their notices, as signed in (a token leaves out what's about their account). */
async function notices(): Promise<string[]> {
  const all = await rest(
    "GET",
    "/user/notices?all=true",
    undefined,
    "Bearer " + session,
  );
  return (all as { subject: { title: string } }[]).map((n) => n.subject.title);
}

let githostd: ChildProcess | undefined;
const fakeEnv = { ...process.env, CLAUDE_CONFIG_DIR: join(home, "claude") };

try {
  ({ token, session } = await claimFirstAdminSession(BASE, code, PERSON));
  // githost can run the person's agents: a key of theirs, as the stand-in takes it.
  const key = await rest("GET", "/user/codespaces/secrets/public-key");
  await rest("PUT", "/user/codespaces/secrets/ANTHROPIC_API_KEY", {
    encrypted_value: sealValue(KEY, String(field(key, "key"))),
    key_id: field(key, "key_id"),
    agents: "all",
  });
  await rest("POST", "/user/repos", { name: "shop", auto_init: true });
  const login = String(
    field(
      await rest("POST", "/user/agents", {
        name: "mover",
        grant: {
          permissions: { contents: "write", issues: "write" },
          repositories: [SHOP],
        },
      }),
      "login",
    ),
  );
  const path = encodeURIComponent(login);
  await rest("PUT", `/repos/${SHOP}/collaborators/${path}`, {
    permission: "push",
  });
  const issue = Number(
    field(
      await rest("POST", `/repos/${SHOP}/issues`, { title: "Somewhere" }),
      "number",
    ),
  );

  // The person's computer: joined with a code, githostd at the fake claude, its agent busy for minutes.
  mkdirSync(join(home, "claude"), { recursive: true });
  writeFileSync(join(home, "claude", ".claude.json"), '{"numStartups": 1}');
  const joined = await joinComputer(BASE, {
    session,
    name: COMPUTER,
    capacity: 2,
  });
  writeRunnerHome(home, {
    host: BASE,
    token: joined.token,
    account: joined.account,
    capacity: 2,
  });
  execFileSync(GITHOSTD, ["trust", "--home", home], {
    env: fakeEnv,
    stdio: "inherit",
  });
  const cfgPath = join(home, "config.json");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      ...(JSON.parse(readFileSync(cfgPath, "utf8")) as object),
      claude: FAKE,
      helper: "tcp:127.0.0.1:0",
      tick_secs: 1,
      report_secs: 5,
      min_free_bytes: 0,
    }),
  );
  const folder = join(home, "agents", login);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, ".fake-claude.json"),
    JSON.stringify({
      sh: ["true"],
      busyMs: 900_000,
      leave: ["sleep", "900"],
      idleMs: 900_000,
    }),
  );
  // githostd starts no agent unless Claude Code's sandbox can run; the fake has none, so these stand in.
  const stand = join(scratch, "stand-ins");
  mkdirSync(stand, { recursive: true });
  for (const program of ["bwrap", "socat"])
    writeFileSync(join(stand, program), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  githostd = spawn(GITHOSTD, ["--home", home], {
    env: {
      ...fakeEnv,
      PATH: `${stand}:${process.env["PATH"] ?? ""}`,
      GITHOSTD_BWRAP_PATH: stand,
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  const runnerId = String(
    field(await rest("GET", "/user/runners"), "runners", 0, "id"),
  );
  const online = await until(
    60,
    async () =>
      field(await rest("GET", "/user/runners"), "runners", 0, "online") ===
      true,
  );
  check(
    "the person's computer is online",
    online !== null,
    `${COMPUTER} (${runnerId}) after ${String(online)} s`,
  );

  // The person's choice: a computer, or githost when it's off. A person's to say, so as signed in.
  await rest(
    "PATCH",
    `/user/agents/${path}`,
    { runs_on: { place: "computer-or-githost" } },
    "Bearer " + session,
  );
  type Row = {
    id: string;
    state: string;
    runner?: string | null;
    place?: string | null;
    overflowed?: string | null;
  };
  const sessions = async (): Promise<Row[]> =>
    field(await rest("GET", `/users/${path}/sessions`), "sessions") as Row[];
  const started = String(
    field(
      await rest("POST", `/users/${path}/sessions`, { message: "Keep at it." }),
      "id",
    ),
  );
  const running = await until(120, async () =>
    (await sessions()).some((s) => s.id === started && s.state === "running"),
  );
  const first = (await sessions()).find((s) => s.id === started);
  check(
    "it runs on the computer",
    running !== null && first?.runner === runnerId,
    JSON.stringify(first),
  );
  if (running === null) throw new Error("the rest would prove nothing");

  // The token its Claude Code holds, from githostd's helper while it answers, as Claude Code caches it.
  type Roster = {
    cwd: string;
    pid?: number;
    flags: { mcpConfig?: string };
  }[];
  const row = (
    JSON.parse(
      readFileSync(join(home, "claude", "fake", "roster.json"), "utf8"),
    ) as Roster
  ).find((r) => r.cwd.endsWith(login));
  const mcp = JSON.parse(readFileSync(row?.flags.mcpConfig ?? "", "utf8")) as {
    mcpServers: Record<string, { headersHelper?: string }>;
  };
  const helper = mcp.mcpServers["githost"]?.headersHelper ?? "";
  // As the session runs it: in its own environment, which carries its nonce (Linux's /proc).
  const sessionEnv = Object.fromEntries(
    readFileSync(`/proc/${String(row?.pid ?? 0)}/environ`, "utf8")
      .split("\0")
      .filter((kv) => kv.includes("="))
      .map((kv) => [
        kv.slice(0, kv.indexOf("=")),
        kv.slice(kv.indexOf("=") + 1),
      ]),
  );
  const asked = spawnSync("/bin/sh", ["-c", helper], {
    encoding: "utf8",
    env: { ...sessionEnv, CLAUDE_CODE_MCP_SERVER_NAME: "githost" },
  });
  if (asked.stdout.trim() === "")
    throw new Error(`the helper said nothing: ${helper}: ${asked.stderr}`);
  const headers = JSON.parse(asked.stdout) as { Authorization?: string };
  const held = headers.Authorization ?? "";
  const comment = async (): Promise<number> =>
    (
      await call(
        "POST",
        `/api/v3/repos/${SHOP}/issues/${String(issue)}/comments`,
        held,
        { body: "Still here." },
      )
    ).status;
  const before = held === "" ? 0 : await comment();
  check(
    "its token acts while it runs",
    before === 201,
    held === "" ? "no token from the helper" : `a comment → ${String(before)}`,
  );

  // githost-runner dies; its session's Claude Code doesn't.
  githostd.kill("SIGKILL");
  const killedAt = Date.now();
  console.log(`${clock()}  githost-runner killed`);
  let heard: string[] = [];
  const gone = await until(GONE_SECS, async () => {
    heard = (await notices()).filter((t) =>
      t.startsWith(COMPUTER + " went offline"),
    );
    return heard.length > 0;
  });
  check(
    "its person hears the computer went offline, with the agent named",
    gone !== null && heard.length === 1 && heard[0]?.includes(login) === true,
    `${String(Math.round((Date.now() - killedAt) / 1000))} s after the kill: ${heard.join(" | ")}`,
  );
  const lost = (await sessions()).find((s) => s.id === started);
  console.log(`${clock()}  the session now: ${JSON.stringify(lost)}`);

  // Woken by its person: it waits for its computer, then starts again on githost, and says why.
  const woke = await call(
    "POST",
    `/api/v3/users/${path}/sessions/${started}/wake`,
    "Bearer " + token,
  );
  console.log(`${clock()}  wake → ${String(woke.status)} ${woke.text}`);
  let moved: Row | undefined;
  const up = await until(WAIT_SECS + UP_SECS, async () => {
    moved = (await sessions()).find((s) => s.id !== started);
    return moved?.state === "running" && containers().length > 0;
  });
  const at = (row: Row | undefined, name: string): number =>
    Date.parse(String(field(row, name)));
  check(
    "it waited fifteen minutes from when its computer was found offline",
    at(moved, "started_at") - at(lost, "since") >= WAIT_SECS * 1000,
    `asleep ${String(field(lost, "since"))}, started ${String(field(moved, "started_at"))}`,
  );
  check(
    "woken, it starts again in githost's container, saying its computer was offline",
    up !== null &&
      moved?.place === "codespace" &&
      moved.overflowed === "offline",
    `after ${String(up ?? UP_SECS)} s: ${JSON.stringify(moved)}, ${String(containers().length)} container(s)`,
  );
  const old = (await sessions()).find((s) => s.id === started);
  check(
    "the session it left is stopping",
    old?.state === "stopping" || old?.state === "ended",
    JSON.stringify(old),
  );
  // The new session's own page, as its person reads it.
  const page = await fetch(
    `${BASE}/agents/${login}/sessions/${moved?.id ?? ""}`,
    { headers: { cookie: `githost_session=${session}` } },
  );
  const words = (await page.text())
    .replace(/<[^>]*>/g, " ")
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/\s+/g, " ");
  const because = /[^.|]*because[^.|]*offline[^.|]*/i.exec(words)?.[0]?.trim();
  check(
    "its session's page says why it's on githost",
    because !== undefined,
    because ?? `no "because … offline" on it (${String(page.status)})`,
  );
  let movedLine: string[] = [];
  await until(30, async () => {
    movedLine = (await notices()).filter((t) =>
      t.startsWith(
        `${login} runs on githost now, since ${COMPUTER} went offline`,
      ),
    );
    return movedLine.length > 0;
  });
  check(
    "its person hears where it went, and why",
    movedLine.length === 1,
    movedLine.length > 0
      ? movedLine.join(" | ")
      : `nothing; they have: ${(await notices()).join(" | ")}`,
  );

  // The Claude Code left on the computer still holds its token: it may save its work, and nothing else.
  const after = await comment();
  check(
    "the token left behind can't act as the agent",
    after === 403 || after === 401,
    `a comment → ${String(after)}`,
  );
  const take = await call("GET", `/api/v3/users/${path}`, held);
  console.log(`${clock()}  a read on it → ${String(take.status)}`);
} catch (e) {
  failures.push("the walk itself");
  console.error(e);
} finally {
  if (failures.length > 0)
    console.log(
      "\n## the serve's log\n" +
        said
          .filter((l) => !l.includes('"status":200'))
          .slice(-150)
          .join("\n"),
    );
  githostd?.kill("SIGKILL");
  spawnSync(process.execPath, [FAKE, "reap"], { env: fakeEnv });
  for (const c of containers())
    spawnSync("docker", ["rm", "-f", c], { encoding: "utf8" });
  serve.kill("SIGTERM");
  await idp.close();
  rmSync(scratch, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}
console.log(
  failures.length > 0 ? `\nWALK FAILED: ${failures.join("; ")}` : "\nWALK OK",
);
process.exit(failures.length > 0 ? 1 : 0);
