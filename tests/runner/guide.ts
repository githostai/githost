// The guide, followed by somebody who already uses Claude Code (docs/using/agents.md, "Set up a computer to
// run agents", then docs/using/computers.md): install, join an organization at a terminal, which goes on running, start an agent, stop it
// with Ctrl-C, run it again, join a project to another account beside it, leave, uninstall. Then
// every difference in their home folder has to have a reason, and their own Claude Code has to be as it was.
//
//   GITHOST_PREBUILT=<dir> node tests/runner/guide.ts <folder for what was printed>
//
// Each command is taken from the guide's own words, in its order, so a step the guide forgot is missing here
// too. githost is served on this machine. Homebrew has to know githostai/tap already: until a release is
// published, that's a tap on this machine (.github/workflows/release.yml).
//
// Two things are made up, since neither is ours to use: the sign-in to Claude, and the model, which
// answers from here. It changes this account's home folder, so it runs only on GitHub's machines.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { servePort } from "../port.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";
import { makeCode } from "./join.ts";

if (process.env.GITHUB_ACTIONS !== "true")
  throw new Error(
    "guide.ts changes the account it runs in: GitHub's machines only",
  );
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const me = homedir();
const mac = process.platform === "darwin";
const kept = process.argv[2] ?? join(root, "guide-walk");
mkdirSync(kept, { recursive: true });
const runners = join(me, ".githost-runner");
if (existsSync(runners)) throw new Error(`${runners} is already there`);

let failed = 0;
function check(what: string, ok: boolean, saw = ""): void {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : `\n     ${saw}`}`);
  if (!ok) failed += 1;
}
async function until(
  what: string,
  secs: number,
  f: () => unknown,
): Promise<boolean> {
  const end = Date.now() + secs * 1000;
  while (Date.now() < end) {
    if ((await f()) === true) return true;
    await sleep(500);
  }
  check(what, false, `not within ${String(secs)} s`);
  return false;
}

/** githost-runner going on at a terminal: what it has said so far, and Ctrl-C, which ends it. */
type Running = { said: () => string; stop: () => Promise<string> };
/** The last one started, for what explains a failure. */
let last: Running | undefined;

// ---- the guide's own words

/** The steps, in docs/using/agents.md, then the rest of what a computer needs, in docs/using/computers.md. */
const guide = ((): string => {
  const agents = readFileSync(join(root, "docs/using/agents.md"), "utf8");
  const from = agents.indexOf("## Set up a computer to run agents");
  const to = agents.indexOf("\n## ", from);
  if (from < 0 || to < 0) throw new Error("the guide's steps aren't there");
  return (
    agents.slice(from, to) +
    readFileSync(join(root, "docs/using/computers.md"), "utf8")
  );
})();
let reached = 0;
/** The next place the guide says `words`, after the last one: the commands are run in its order. */
function says(words: string): string {
  const at = guide.indexOf(words, reached);
  if (at < 0)
    throw new Error(
      `the guide doesn't say this, or not in this order: ${words}`,
    );
  reached = at + words.length;
  return words;
}
/**
 * The block of commands that begins with `start`, whole, wherever the guide has it. It's read out of its order: the page's
 * own command installs and joins at once, and what installs alone comes later, for whoever has no page.
 */
function block(start: string): string {
  const at = guide.indexOf("```sh\n" + start, reached);
  if (at < 0) throw new Error(`the guide has no block that begins: ${start}`);
  return guide.slice(at + 6, guide.indexOf("\n```", at));
}

// ---- the model, made up: each session it's asked by does what its first words name

const BEATS = "walk-their-own-session";
const WORKS = "walk-the-agent";
/** Said to the agent once more: githost-runner is killed while it waits, and then it tries again. */
const KILLED = "walk-outlives-its-runner";
/** What a session's hook tells it once githost-runner is gone, as the model is sent it. */
const STOPPED = "githost-runner has stopped on this computer";
/** What every answer of the model says it used, so what githost counted can be told from how many it gave. */
const USED = { input_tokens: 1000, output_tokens: 100 };
let refused = false;
const beat = join(me, "project", "beat");
const asked: Record<string, number> = {};
const model = createServer((req, res) => {
  let body = "";
  req.on("data", (d: Buffer) => (body += d.toString()));
  req.on("end", () => {
    if (req.url?.includes("count_tokens") === true)
      return json(res, { input_tokens: 1 });
    if (req.url?.includes("/messages") !== true) return json(res, {});
    const q = JSON.parse(body) as {
      tools?: unknown[];
      messages: unknown[];
      stream?: boolean;
    };
    const said = JSON.stringify(q.messages);
    const who = said.includes(BEATS)
      ? BEATS
      : said.includes(WORKS)
        ? WORKS
        : "other";
    const n = (asked[who] = (asked[who] ?? 0) + 1);
    const steps = said.split('"tool_result"').length - 1;
    refused ||= said.includes(STOPPED);
    appendFileSync(
      join(kept, "model.txt"),
      `${new Date().toISOString()} ${who} request ${String(n)}: ${String(q.tools?.length ?? 0)} tools, ${String(steps)} answers; last: ${said.slice(-600)}\n`,
    );
    let run = "";
    if ((q.tools?.length ?? 0) > 0) {
      // Their own session goes on through the whole walk, and shows it's there every few seconds.
      if (who === BEATS)
        run = `date >> '${beat}'; perl -e 'select(undef, undef, undef, 4)'`;
      // Told again after githost-runner was killed: what it does after the wait must be refused.
      const killed = said.split(KILLED);
      const since = (killed.at(-1) ?? "").split('"tool_result"').length - 1;
      if (who === WORKS && killed.length > 1 && since === 0)
        run =
          "echo > waiting; perl -e 'select(undef, undef, undef, 20)'; echo waited";
      else if (who === WORKS && killed.length > 1 && since === 1)
        run = "echo after its runner was killed > acted";
      else if (who === WORKS && steps === 0)
        run = "pwd; echo made by the agent > made; ls";
      // Long enough for anything Claude Code does by itself in a session's first minutes.
      if (who === WORKS && steps === 1)
        run = "perl -e 'select(undef, undef, undef, 90)'; echo waited";
    }
    reply(res, q.stream === true, run === "" ? undefined : run, n);
  });
});
function json(res: ServerResponse, v: unknown): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(v));
}
function reply(
  res: ServerResponse,
  streamed: boolean,
  run: string | undefined,
  n: number,
): void {
  const input = { command: run, description: "x" };
  const content =
    run === undefined
      ? { type: "text", text: "Done." }
      : { type: "tool_use", id: `toolu_${String(n)}`, name: "Bash", input };
  const stop = run === undefined ? "end_turn" : "tool_use";
  const message = {
    id: `msg_${String(n)}`,
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content: [content],
    stop_reason: stop,
    stop_sequence: null,
    usage: USED,
  };
  if (!streamed) return json(res, message);
  res.writeHead(200, { "content-type": "text/event-stream" });
  const events = [
    {
      type: "message_start",
      message: { ...message, content: [], stop_reason: null },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block:
        run === undefined
          ? { type: "text", text: "" }
          : { ...content, input: {} },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta:
        run === undefined
          ? { type: "text_delta", text: "Done." }
          : { type: "input_json_delta", partial_json: JSON.stringify(input) },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: stop, stop_sequence: null },
      usage: { output_tokens: USED.output_tokens },
    },
    { type: "message_stop" },
  ];
  for (const e of events)
    res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
}
await new Promise<void>((done) => model.listen(0, "127.0.0.1", () => done()));
const at = model.address();
if (at === null || typeof at === "string") throw new Error("no port");

// ---- the person: their shell, and how what they run is kept

/** Their shell's environment: no sign of Claude Code around it, and the made-up sign-in. */
const shell: NodeJS.ProcessEnv = {
  ...process.env,
  PATH: `${join(me, ".local/bin")}:${process.env["PATH"] ?? ""}`,
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${String(at.port)}`,
  CLAUDE_CODE_OAUTH_TOKEN: "made-up-for-this-walk", // secrets-ok
};
delete shell["CLAUDECODE"];

/** Run `command` as they'd type it, and keep what it said under `name`. */
async function types(
  name: string,
  command: string,
  cwd = me,
): Promise<{ code: number | null; said: string }> {
  const c = spawn("bash", ["-c", command], {
    cwd,
    env: shell,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let said = "";
  for (const out of [c.stdout, c.stderr])
    out.on("data", (d: Buffer) => (said += d.toString()));
  const late = setTimeout(() => c.kill("SIGKILL"), 900_000);
  // Not "close": Claude Code's background service may keep the pipes of what started it.
  const code = await new Promise<number | null>((done) => c.on("exit", done));
  await sleep(300);
  clearTimeout(late);
  keep(name, command, said, code);
  return { code, said };
}
function keep(
  name: string,
  command: string,
  said: string,
  code: number | null,
): void {
  const text = `$ ${command}\n${said.trimEnd()}\n[ended ${String(code)}]\n\n`;
  appendFileSync(join(kept, "walk.txt"), text);
  console.log(`--- ${name}\n${text}`);
}
/** The same at a terminal: `script` makes one. */
function terminal(command: string, cwd = me): ChildProcess {
  return mac
    ? // A Mac's script refuses a socket for its input, which is what this gets; a shell's pipe it takes.
      spawn("sh", ["-c", 'cat | script -q /dev/null bash -c "$0"', command], {
        cwd,
        env: shell,
      })
    : spawn("script", ["-qec", command, "/dev/null"], { cwd, env: shell });
}

// ---- pictures of the home folder

/** What this walk itself needs there, and what GitHub's machine keeps: no part of the picture. */
const OURS = [
  root,
  kept,
  process.env["RUNNER_TEMP"] ?? "",
  join(me, "work"),
  join(me, "runners"),
  join(me, "actions-runner"),
]
  .concat(
    [
      ".npm",
      "Library/Caches/pnpm",
      "Library/pnpm",
      ".local/share/pnpm",
      ".local/state/pnpm",
      ".cache/pnpm",
      ".cache/node",
      ".cache/astro",
      ".config/.wrangler",
      ".wrangler",
      "Library/Preferences/.wrangler",
      "setup-pnpm",
    ].map((p) => join(me, p)),
  )
  .filter((p) => p !== "");
type Picture = Map<string, string>;
function picture(): Picture {
  const found: Picture = new Map();
  const walk = (dir: string): void => {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const p = join(dir, name);
      if (OURS.includes(p)) continue;
      let s;
      try {
        s = lstatSync(p);
      } catch {
        continue;
      }
      const rel = relative(me, p);
      if (s.isSymbolicLink()) found.set(rel, `a link to ${readlinkSync(p)}`);
      else if (s.isDirectory()) {
        found.set(rel, "a folder");
        walk(p);
      } else
        found.set(
          rel,
          `${String(s.size)} bytes, ${String(s.mtimeMs)}${small(p, s.size)}`,
        );
    }
  };
  walk(me);
  return found;
}
function small(p: string, size: number): string {
  if (size > 1_000_000) return "";
  try {
    return ` ${createHash("sha256").update(readFileSync(p)).digest("hex").slice(0, 12)}`;
  } catch {
    return "";
  }
}

/** Why a difference is there. Anything none of these names is a fault. */
const REASONS: readonly { why: string; of: RegExp }[] = [
  {
    why: "`leave` says it leaves this: the agents' folders and the log, until they're deleted",
    of: /^\.githost-runner(\/projects(\/[^/]+)?)?(\/(agents|records\.jsonl|service\.log)(\/|$)|$)/,
  },
  {
    why: "the settings the person wrote for their agents: theirs to delete",
    of: /^\.githost-runner\/settings\.json$/,
  },
  {
    why: "Claude Code does this on any day: its background service, its lists of sessions, its caches",
    of: /^\.claude\/(daemon|daemon\.log|daemon\.lock|daemon\.status\.json|jobs|cache|backups|history\.jsonl|sessions|session-env|shell-snapshots|statsig|telemetry|todos|file-history|debug|tasks|ide|dev-mods|plugins|paste-cache|stats-cache\.json|\.last-[a-z-]+(\.json)?)(\/|$)/,
  },
  {
    why: "Claude Code's own record of a conversation",
    of: /^\.claude\/projects(\/|$)/,
  },
  {
    why: "Claude Code's state: looked at entry by entry below",
    of: /^\.claude\.json$/,
  },
  {
    why: "Claude Code's caches and locks",
    of: /^(\.cache\/claude(-cli-nodejs)?|\.local\/state\/claude|Library\/Caches\/claude-cli-nodejs)(\/|$)/,
  },
  {
    why: "Claude Code does this whenever it opens on a Mac",
    of: /^Applications(\/Claude Code URL Handler\.app(\/|$)|$)/,
  },
  { why: "their own session, at work", of: /^project\/beat$/ },
  { why: "their own hook, in their agents' sessions", of: /^project\/hooked$/ },
  {
    why: "Homebrew trusts the tap the guide installs from, as it does any tap",
    of: /^(\.homebrew\/trust\.json|\.config\/homebrew(\/trust\.json(\.lock)?)?)$/,
  },
  {
    why: "Claude Code's sandbox, in a session of the agent's: empty places it keeps closed, as in any sandboxed session",
    of: /^\.claude\/(\.cc-writes|bridge-spawn|child-logs|seed-admin|ssh)$/,
  },
  {
    why: "the Mac's own services, on any day",
    of: /^(Library\/(Application Support\/(AddressBook|networkserviceproxy)|AppleMediaServices|Preferences\/diagnostics_agent\.plist|CoreFollowUp|Developer\/CoreSimulator|DoNotDisturb|HomeKit|Logs\/(CoreSimulator|CrashReporter|hca\.log|com\.apple\.[^/]+))|Pictures\/Photos Library\.photoslibrary\/(private\/com\.apple\.photoanalysisd|resources\/caches|database\/Photos\.sqlite-(shm|wal))|Movies\/TV\/TV Library\.tvlibrary)(\/|$)/,
  },
  {
    why: "Homebrew's downloads and logs",
    of: /^(\.cache|Library\/Caches|Library\/Logs)\/Homebrew(\/|$)/,
  },
  {
    why: "the Mac's own, for whoever is signed in",
    of: /^Library\/(Application Support\/(CrashReporter|com\.apple|Knowledge|CallHistory|FileProvider)|Saved Application State|Preferences\/(com\.apple|ByHost)|Metadata|HTTPStorages|Biome|DuetExpertCenter|IntelligencePlatform|Trial|Suggestions|Daemon Containers|Containers|Group Containers|Caches\/(com\.apple|GeoServices|CloudKit|FamilyCircle)|Logs\/DiagnosticReports|Assistant|Keychains|Weather|Accounts|Calendars|Messages|Safari|Cookies|Photos|Mobile Documents|Shortcuts|studentd|StatusKit|Sharing|Autosave Information|LanguageModeling|News|Spelling|UnifiedAssetFramework|ContainerManager|Application Scripts|IdentityServices|PersonalizationPortrait)/,
  },
  {
    // Each run on a Mac finds another of its services touching its own files, so they're named by
    // where they live rather than one by one. What would be ours is still caught: a launch agent
    // left behind, or anything that names githost or Claude Code.
    why: "macOS's own, in the folders it keeps for whoever is signed in",
    of: /^(?!Library\/LaunchAgents(\/|$))(?!.*(githost|claude|anthropic))(Library|Pictures|Movies|Music)\//i,
  },
  {
    why: "folders that were there, with something new in them",
    of: /^(Library|Library\/Caches|Library\/Logs|\.cache|\.local|\.local\/state|\.config)$/,
  },
];

/** Compare with `was`, give every difference its reason, and fail on one without. */
function compare(when: string, was: Picture, now: Picture): void {
  const by = new Map<string, string[]>();
  const differ = [...new Set([...was.keys(), ...now.keys()])].sort();
  for (const p of differ) {
    const [a, b] = [was.get(p), now.get(p)];
    if (a === b) continue;
    const how =
      a === undefined ? "added" : b === undefined ? "gone" : "changed";
    const why = REASONS.find((r) => r.of.test(p))?.why ?? "NO REASON: A FAULT";
    by.set(why, [
      ...(by.get(why) ?? []),
      `${how}: ${p}${how === "changed" ? ` (${a ?? ""}, now ${b ?? ""})` : ` (${b ?? a ?? ""})`}`,
    ]);
  }
  let text = `# ${when}\n`;
  for (const [why, what] of by)
    text += `\n## ${why} (${String(what.length)})\n${what.join("\n")}\n`;
  appendFileSync(join(kept, "differences.md"), text + "\n");
  for (const [why, what] of by)
    console.log(
      `     ${why}: ${String(what.length)}, such as ${what.slice(0, 3).join("; ")}`,
    );
  const faults = by.get("NO REASON: A FAULT") ?? [];
  check(
    `${when}: every difference in the home folder has a reason`,
    faults.length === 0,
    faults.slice(0, 60).join("\n     "),
  );
}

/** `~/.claude.json`, without what Claude Code counts and times by itself. */
interface State {
  projects?: Record<string, Record<string, unknown>>;
  [k: string]: unknown;
}
const brief = (v: unknown): string =>
  v === undefined ? "(none)" : JSON.stringify(v).slice(0, 200);
const state = (): State =>
  JSON.parse(readFileSync(join(me, ".claude.json"), "utf8")) as State;
function compareState(when: string, was: State, now: State): void {
  const same = (a: unknown, b: unknown): boolean =>
    JSON.stringify(a) === JSON.stringify(b);
  const lines: string[] = [];
  for (const k of new Set([...Object.keys(was), ...Object.keys(now)]))
    if (k !== "projects" && !same(was[k], now[k]))
      lines.push(`${k}: ${brief(was[k])} -> ${brief(now[k])}`);
  const [a, b] = [was.projects ?? {}, now.projects ?? {}];
  for (const p of new Set([...Object.keys(a), ...Object.keys(b)]))
    if (!same(a[p], b[p]))
      lines.push(`projects ${p}: ${brief(a[p])} -> ${brief(b[p])}`);
  appendFileSync(
    join(kept, "differences.md"),
    `# ${when}: ~/.claude.json, entry by entry\n\n${lines.join("\n")}\n\n`,
  );
  console.log(lines.map((l) => `     .claude.json ${l}`).join("\n"));
  const trusts = (s: State): string[] =>
    Object.entries(s.projects ?? {})
      .filter(([, v]) => v["hasTrustDialogAccepted"] === true)
      .map(([p]) => p)
      .sort();
  check(
    `${when}: Claude Code trusts the folders it did, and no more`,
    same(trusts(was), trusts(now)),
    `${trusts(was).join(", ")}; now ${trusts(now).join(", ")}`,
  );
  const mine = join(me, "project");
  check(
    `${when}: their project's entry still says what they chose`,
    b[mine]?.["hasTrustDialogAccepted"] === true,
    JSON.stringify(b[mine]),
  );
}

// ---- a githost on this machine

const PORT = await servePort();
const BASE = `http://127.0.0.1:${PORT}`;
const CLAIM = randomBytes(24).toString("hex");
const idp = await claimIdp(BASE, ["ada", "ines"]);
const serving = spawn("pnpm", ["serve:system"], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(PORT),
    ACCEPTANCE_TOKEN: randomBytes(16).toString("hex"),
    ADMIN_CLAIM: CLAIM,
    ...idp.env,
  },
  stdio: ["ignore", "pipe", "inherit"],
  detached: true,
});
await new Promise<void>((done, no) => {
  createInterface({ input: serving.stdout }).on(
    "line",
    (l) => l.includes("ready") && done(),
  );
  serving.on("exit", (c) => no(new Error(`serve ended ${String(c)}`)));
});
async function ask<T>(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<T> {
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  if (!r.ok)
    throw new Error(
      `${method} ${path}: ${String(r.status)} ${text.slice(0, 400)}`,
    );
  return (text === "" ? {} : JSON.parse(text)) as T;
}

try {
  const admin = await claimFirstAdminSession(BASE, CLAIM, "ada");
  await ask("POST", "/api/v3/admin/users", admin.token, { login: "ines" });
  const link = await ask<{ url: string }>(
    "POST",
    "/api/admin/signin/links",
    admin.session,
    { login: "ines" },
  );
  const ines = await signInByLink(BASE, link.url, "ines", "ines");
  /** An organization of theirs with an agent in it, by the agent's login. */
  const withAgent = async (org: string, name: string): Promise<string> => {
    await ask("POST", "/api/v3/admin/organizations", ines.token, {
      login: org,
    });
    const made = await ask<{ login: string }>(
      "POST",
      `/api/v3/orgs/${org}/agents`,
      ines.token,
      {
        name,
        repositories: "all",
        role: "triage",
        budget_usd: 5,
      },
    );
    return made.login;
  };
  await walk(
    ines,
    await withAgent("quarry", "scribe"),
    await withAgent("slate", "ferry"),
  );
} catch (e) {
  check(
    "the walk goes to its end",
    false,
    e instanceof Error ? (e.stack ?? e.message) : String(e),
  );
} finally {
  await explain();
  if (serving.pid !== undefined) process.kill(-serving.pid, "SIGTERM");
  model.close();
  await idp.close();
}
console.log(failed === 0 ? "all ok" : `${String(failed)} failed`);
process.exit(failed === 0 ? 0 : 1);

/**
 * From here on, as each new entry appears at the top of the home folder or of ~/.claude: when, and
 * which of Claude Code's, githost-runner's and the sandbox's processes were running then, so every
 * difference can be traced to who made it. For a JSON file, the shape of its keys, never their values.
 */
function watchWhoMakes(): () => void {
  const where = [me, join(me, ".claude")];
  const seen = new Set(where.flatMap((d) => names(d).map((n) => join(d, n))));
  const log = join(kept, "appeared.txt");
  // Each key, and for a string how long it is: whether a token is there, never what it is.
  const shape = (v: unknown, at: string): string[] =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.entries(v).flatMap(([k, w]) => [
          typeof w === "string"
            ? `${at}${k} (${String(w.length)} characters)`
            : `${at}${k}`,
          ...shape(w, `${at}${k}.`),
        ])
      : [];
  const timer = setInterval(() => {
    const fresh = where
      .flatMap((d) => names(d).map((n) => join(d, n)))
      .filter((p) => !seen.has(p));
    if (fresh.length === 0) return;
    const ps = spawnSync("ps", ["-eo", "pid,ppid,etime,args"], {
      encoding: "utf8",
    })
      .stdout.split("\n")
      .filter(
        (l) => /claude|githost|bwrap|seccomp/.test(l) && !/\bps -eo\b/.test(l),
      )
      .map((l) => l.slice(0, 220));
    for (const p of fresh) {
      seen.add(p);
      let keys = "";
      if (p.endsWith(".json"))
        try {
          keys = ` keys: ${shape(JSON.parse(readFileSync(p, "utf8")), "").join(", ")}`;
        } catch {
          keys = " (not JSON yet)";
        }
      appendFileSync(
        log,
        `${new Date().toISOString()} ${relative(me, p)}${keys}\n`,
      );
    }
    appendFileSync(log, `${ps.join("\n")}\n\n`);
  }, 100);
  timer.unref();
  return () => clearInterval(timer);
}

/** On a Mac, the services the login Keychain has entries for, by name only: what Claude Code keeps
 * there instead of in files, which the picture of the home folder can't see. */
function keychain(): string[] {
  if (!mac) return [];
  const out = spawnSync("security", ["dump-keychain"], {
    encoding: "utf8",
  }).stdout;
  return [
    ...new Set(
      out.split("\n").flatMap((l) => /"svce"<blob>="(.*)"/.exec(l)?.[1] ?? []),
    ),
  ].sort();
}

function names(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

async function walk(
  ines: { token: string; session: string },
  agent: string,
  clients: string,
): Promise<void> {
  // ---- before: somebody who uses Claude Code here. Its own installer, its updater on.
  await types(
    "their Claude Code",
    "curl -fsSL https://claude.ai/install.sh | bash -s latest",
  );
  const project = join(me, "project");
  const harbor = join(me, "harbor");
  mkdirSync(join(harbor, "src"), { recursive: true });
  mkdirSync(join(project, "plugin/.claude-plugin"), { recursive: true });
  mkdirSync(join(project, "plugin/ours/.claude-plugin"), { recursive: true });
  mkdirSync(join(project, "plugin/ours/commands"), { recursive: true });
  const into = (p: string, v: unknown): void =>
    writeFileSync(
      join(project, p),
      typeof v === "string" ? v : JSON.stringify(v),
    );
  into("plugin/.claude-plugin/marketplace.json", {
    name: "theirs",
    owner: { name: "ines" },
    plugins: [{ name: "ours", source: "./ours", description: "A command" }],
  });
  into("plugin/ours/.claude-plugin/plugin.json", {
    name: "ours",
    version: "1.0.0",
    description: "A command",
  });
  into("plugin/ours/commands/hello.md", "Say hello.\n");
  const settings = join(me, ".claude/settings.json");
  mkdirSync(dirname(settings), { recursive: true });
  const hooked = join(project, "hooked");
  writeFileSync(
    settings,
    JSON.stringify({
      permissions: { allow: ["Bash"] },
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: "command",
                command: `{ pwd; env; echo; } >> '${hooked}'`,
              },
            ],
          },
        ],
      },
    }),
  );
  const file = join(me, ".claude.json");
  const was: State = existsSync(file) ? state() : {};
  was["hasCompletedOnboarding"] = true;
  was.projects = {
    ...was.projects,
    [project]: { hasTrustDialogAccepted: true },
  };
  writeFileSync(file, JSON.stringify(was));
  for (const c of [
    `claude plugin marketplace add '${join(project, "plugin")}'`,
    "claude plugin install ours@theirs",
  ]) {
    const r = await types("a plugin of theirs", c);
    check(`${c.split(" '")[0] ?? c}`, r.code === 0, r.said);
  }
  const own = await types(
    "a background session of theirs",
    `claude --bg --permission-mode acceptEdits "Keep going. ${BEATS}"`,
    project,
  );
  check("their own background session starts", own.code === 0, own.said);
  await until("their own session is at work", 120, () => existsSync(beat));
  // What Claude Code does by itself in a session's first minute is done before the first picture.
  await sleep(60_000);
  const { said: which } = await types(
    "which claude",
    'which claude; readlink "$(which claude)"; claude --version',
  );
  const plugins = await types("their plugins", "claude plugin list");
  const chosen = readFileSync(settings, "utf8");
  const hooksBefore = readFileSync(hooked, "utf8")
    .split("\n")
    .filter((l) => l.startsWith("/"));
  const [before, stateBefore, keysBefore] = [picture(), state(), keychain()];
  const unwatch = watchWhoMakes();

  // ---- the guide, in its order
  let r = await types("install", block("brew install"));
  check("it installs", r.code === 0, r.said);

  says("**Make a code.**");
  const page = await makeCode(BASE, { session: ines.session, org: "quarry" });
  says("githost-runner join ");
  // Pasted in an editor's terminal, which opens in a project: it's for the whole computer all the same.
  let running = await joins(page, project);
  const joined = running.said();
  check(
    "join: the computer is on githost",
    joined.includes("This computer is on "),
    joined,
  );
  check(
    "join: it says what it changes first",
    joined.indexOf(".claude.json") > 0 &&
      joined.indexOf(".claude.json") < joined.indexOf("[y/N]"),
    joined,
  );
  check(
    "join, in a project's folder: it says it's for the whole computer",
    joined
      .replaceAll(/\s+/g, " ")
      .includes("whichever folder you run githost-runner in"),
    joined,
  );
  check(
    "join goes straight on running",
    joined.includes("Standing by for your agents."),
    joined,
  );
  // What's done that the guide doesn't say, because the sign-in and the model are made up: config.json
  // passes the sign-in on to the agents' sessions, and the agents' settings.json names a mode, since Claude
  // Code's `auto` needs a real model for its safety check. githost-runner reads config.json as it starts, so
  // it's stopped and run again.
  const config = join(runners, "config.json");
  const cfg = JSON.parse(readFileSync(config, "utf8")) as Record<
    string,
    unknown
  >;
  check(
    "join: it asks one question",
    joined.split("[y/N]").length === 2,
    joined,
  );
  await running.stop();
  writeFileSync(
    config,
    JSON.stringify({
      ...cfg,
      pass_env: ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL"],
    }),
  );
  writeFileSync(
    join(runners, "settings.json"),
    JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }),
  );
  says("## Run it and stop it");
  running = await runs("run it", says("githost-runner"));

  const sessions = async (): Promise<{ id: string; state: string }[]> =>
    (
      await ask<{ sessions: { id: string; state: string }[] }>(
        "GET",
        `/api/v3/users/${agent}/sessions`,
        ines.token,
      )
    ).sessions;
  // Which of Claude Code's own folders are there before an agent's session, and after it: so each new one
  // is the person's session's or the agent's.
  const theirs = "ls -A ~/.claude; date";
  await types("Claude Code's folders, before the agent's session", theirs);
  await ask("POST", `/api/v3/users/${agent}/sessions`, ines.token, {
    message: `Make a file. ${WORKS}`,
  });
  const folder = join(runners, "agents", agent);
  await until("the agent works in its folder", 240, () =>
    existsSync(join(folder, "made")),
  );
  await types("Claude Code's folders, once the agent has worked", theirs);
  check(
    "it says in a line that the agent started",
    running.said().includes(`${agent} started`),
    running.said(),
  );
  const status = says("githost-runner status");
  r = await types("status", status);
  check(
    "status lists the agent's session",
    r.code === 0 && r.said.includes(agent),
    r.said,
  );
  await until(
    "the agent did all it was told",
    240,
    () => (asked[WORKS] ?? 0) >= 3,
  );
  // The plugin inside githost-runner reports the turn, and a githost newer than it has to go on taking that (githost#695).
  type Reported = {
    activity: string;
    models: { output_tokens: number }[];
  } | null;
  let reported: Reported = null;
  const written = (): number =>
    (reported?.models ?? []).reduce((sum, m) => sum + m.output_tokens, 0);
  await until("githost hears that the agent's turn is over", 120, async () => {
    const { sessions: all } = await ask<{
      sessions: { reported_usage: Reported }[];
    }>("GET", `/api/v3/users/${agent}/sessions`, ines.token);
    reported = all[0]?.reported_usage ?? null;
    return reported?.activity === "idle" && written() >= 3 * USED.output_tokens;
  });
  // Claude Code may ask the model something beside the turn, which the plugin needn't see.
  check(
    "what the turn used is counted, and once",
    written() >= 3 * USED.output_tokens &&
      written() <= (asked[WORKS] ?? 0) * USED.output_tokens,
    `${JSON.stringify(reported)} for ${String(asked[WORKS])} answers`,
  );
  console.log(
    `     output tokens counted: ${String(written())}, of ${String(asked[WORKS])} answers of ${String(USED.output_tokens)}`,
  );
  says("Stop it (Ctrl-C");
  let said = await running.stop();
  check(
    "Ctrl-C stops it, and it says so",
    said.includes("githost-runner stopped."),
    said,
  );
  check(
    "and says the agent went to sleep",
    said.includes(`${agent} is asleep`),
    said,
  );
  await until("githost hears the agent is asleep", 60, async () =>
    (await sessions()).some((s) => s.state === "asleep"),
  );
  await types("Claude Code's folders, once stopped", theirs);
  r = await types("status, stopped", status);
  says("Run it again");
  running = await runs("run it again", "githost-runner");
  await until("githost still has its session", 60, async () =>
    (await sessions()).some((s) => s.state !== "ended"),
  );

  // Killed where it can't say goodbye, githost-runner leaves the agent's Claude Code going: it may act
  // only while githost-runner runs, so what it tries after the kill is refused, and it's told why.
  // A message to the agent, which wakes its session: a new session would be refused beside it.
  await ask("POST", `/api/v3/users/${agent}/messages`, ines.token, {
    text: `Wait, then make another file. ${WORKS} ${KILLED}`,
  });
  await until("the agent is waiting", 240, () =>
    existsSync(join(folder, "waiting")),
  );
  const killed = spawnSync("pkill", ["-9", "-x", "-f", "githost-runner"]);
  check("githost-runner is killed", killed.status === 0, String(killed.status));
  await until(
    "the agent's next tool is refused, and it's told why",
    90,
    () => refused,
  );
  check(
    "it did nothing once githost-runner was gone",
    !existsSync(join(folder, "acted")),
  );
  running = await runs("run it after the kill", "githost-runner");

  // Beside it, another project's agents, from another organization.
  says("join in that project's folder:");
  const other = await joins(
    await makeCode(BASE, { session: ines.session, org: "slate" }),
    harbor,
  );
  check(
    "a project's join says it's for that folder, and goes on running",
    other.said().includes("It joins for") &&
      other.said().includes("Standing by for your agents."),
    other.said(),
  );
  await ask("POST", `/api/v3/users/${clients}/sessions`, ines.token, {
    message: `Make a file. ${WORKS}`,
  });
  const projects = join(runners, "projects");
  const theirMade = (): string[] =>
    names(projects)
      .map((p) => join(projects, p, "agents", clients, "made"))
      .filter((p) => existsSync(p));
  await until(
    "the project's agent works in the project's own folder of agents",
    240,
    () => theirMade().length === 1,
  );
  check(
    "each githost-runner starts its own account's agents, and only those",
    other.said().includes(`${clients} started`) &&
      !other.said().includes(agent) &&
      !running.said().includes(clients) &&
      !existsSync(join(runners, "agents", clients)),
    `the project's:\n${other.said()}\ntheirs:\n${running.said()}`,
  );
  says("does `githost-runner status`");
  r = await types("status, in the project", status, join(harbor, "src"));
  check(
    "status in the project lists its agent, and not the other account's",
    r.code === 0 && r.said.includes(clients) && !r.said.includes(agent),
    r.said,
  );
  r = await types("status, anywhere else", status);
  check(
    "status anywhere else doesn't list the project's agent",
    r.code === 0 && !r.said.includes(clients),
    r.said,
  );
  said = await other.stop();
  check(
    "Ctrl-C stops the project's, and its agent goes to sleep",
    said.includes(`${clients} is asleep`) &&
      said.includes("githost-runner stopped."),
    said,
  );
  r = await types("leave, in the project", "githost-runner leave", harbor);
  check("the project leaves", r.code === 0, r.said);
  check(
    "with another computer joined, it doesn't say how to delete the program",
    !r.said.includes("still installed"),
    r.said,
  );
  check(
    "their own githost-runner went on all the while",
    !running.said().includes("githost-runner stopped."),
    running.said(),
  );
  check(
    "nothing was put in the project's folder",
    names(harbor).join() === "src" && names(join(harbor, "src")).length === 0,
    names(harbor).join(),
  );
  said = await running.stop();
  check(
    "Ctrl-C stops it again",
    said.includes("githost-runner stopped."),
    said,
  );

  await types("Claude Code's folders, before `leave`", theirs);
  r = await types("leave", says("githost-runner leave"));
  says("If `githost-runner` is running, stop it");
  await types("Claude Code's folders, after `leave`", theirs);
  // What the agent's session said of githost's server, as `leave` ended it: whether it was refused,
  // and what it did then.
  await types(
    "the agent's session's log of githost's server",
    `for f in $(ls -t ${mac ? "~/Library/Caches" : "~/.cache"}/claude-cli-nodejs/*/mcp-logs-githost/* 2>/dev/null | head -2); do echo "== $f"; tail -c 4000 "$f"; echo; done`,
  );
  check("leave", r.code === 0, r.said);
  check(
    "leave: it says how to delete the program, as it was installed",
    r.said
      .replace(/\s+/g, " ")
      .includes("To delete it, run: brew uninstall githost-runner"),
    r.said,
  );
  const listed = await ask<{ runners: unknown[] }>(
    "GET",
    "/api/v3/orgs/quarry/runners",
    ines.token,
  );
  check(
    "and githost no longer has the computer",
    listed.runners.length === 0 ||
      JSON.stringify(listed.runners).includes("left"),
    JSON.stringify(listed),
  );
  const asBefore = async (when: string): Promise<void> => {
    const v = await types(
      `which claude, ${when}`,
      'which claude; readlink "$(which claude)"; claude --version',
    );
    check(
      `${when}: \`claude\` is the one they had`,
      v.said === which,
      `${which}; now ${v.said}`,
    );
    const size = (): number => readFileSync(beat, "utf8").length;
    const n = size();
    await until(
      `${when}: their own session is still at work`,
      30,
      () => size() > n,
    );
    check(
      `${when}: their settings are as they were`,
      readFileSync(settings, "utf8") === chosen,
    );
    if (mac) {
      const added = keychain().filter((k) => !keysBefore.includes(k));
      check(
        `${when}: the Keychain has no entry it didn't have`,
        added.length === 0,
        added.join(", "),
      );
    }
    const p = await types(`their plugins, ${when}`, "claude plugin list");
    check(
      `${when}: their plugins are the same`,
      p.said === plugins.said,
      p.said,
    );
    // Their settings are their agents' too.
    const ran = readFileSync(hooked, "utf8")
      .split("\n")
      .filter((l) => l.startsWith(runners));
    check(
      `${when}: their hook ran in their agents' sessions`,
      ran.length > 0,
      "it ran in none",
    );
    compare(when, before, picture());
    compareState(when, stateBefore, state());
  };
  await asBefore("after `leave`");
  appendFileSync(
    join(kept, "walk.txt"),
    `(hooks of theirs that ran before: ${String(hooksBefore.length)})\n\n`,
  );

  says("so you can delete them");
  rmSync(runners, { recursive: true, force: true });
  r = await types("uninstall", "brew uninstall githost-runner");
  check("it uninstalls", r.code === 0, r.said);
  await asBefore("after uninstalling, with the agents' folders deleted");
  unwatch();
  check("nothing of githost-runner's is left", !existsSync(runners));

  // A new session of theirs: nothing of an agent's in it, and it answers.
  r = await types("claude answers them", 'claude -p "Say hello."', project);
  check(
    "`claude` answers them",
    r.code === 0 && r.said.includes("Done."),
    r.said,
  );
  const last =
    readFileSync(hooked, "utf8").trimEnd().split("\n\n").at(-1) ?? "";
  const odd = last
    .split("\n")
    .filter(
      (l) =>
        l.includes(".githost-runner") ||
        /^(GITHOST_SESSION|GITHOST_AGENT|DISABLE_)/.test(l),
    );
  check(
    "and nothing of an agent's is in their session",
    odd.length === 0,
    odd.join("\n"),
  );
  const opens = terminal("claude");
  let shown = "";
  opens.stdout?.on("data", (d: Buffer) => (shown += d.toString()));
  await until("`claude` opens at a terminal", 60, () =>
    /Claude Code|shortcuts|❯/.test(shown),
  );
  opens.kill();
  keep(
    "claude opens",
    "claude",
    stripVTControlCharacters(shown).slice(0, 1500),
    0,
  );
}

function keeps(
  name: string,
  command: string,
  c: ChildProcess,
): Running & { output: { said: string } } {
  const output = { said: "" };
  const closed = new Promise<number | null>((done) => c.on("close", done));
  const run = {
    output,
    said: () => output.said,
    stop: async (): Promise<string> => {
      c.stdin?.write("\x03");
      const late = setTimeout(() => c.kill("SIGKILL"), 120_000);
      const code = await closed;
      clearTimeout(late);
      keep(name, command, output.said, code);
      return output.said;
    },
  };
  last = run;
  return run;
}

/** The command the page shows, at a terminal: yes to the account, yes on the page, and it goes on running. */
async function joins(
  page: Awaited<ReturnType<typeof makeCode>>,
  cwd = me,
): Promise<Running> {
  const c = terminal(page.command, cwd);
  const run = keeps("join", page.command, c);
  let answered = false;
  let added = false;
  let skipped = false;
  const read = (d: Buffer): void => {
    run.output.said += stripVTControlCharacters(
      d.toString().replaceAll("\r", ""),
    );
    const said = run.output.said;
    if (!answered && said.includes("[y/N]")) {
      answered = true;
      setTimeout(() => c.stdin?.write("y\n"), 300);
    }
    // The words come with the question; the page can add it once githost has the yes.
    const words = said.includes("Waiting for the page")
      ? /three words:\n\n\s+(\S+ \S+ \S+)\n/.exec(said)?.[1]
      : undefined;
    if (words !== undefined && !added) {
      added = true;
      void page
        .add(words)
        .then((ok) => check("the page adds it, on the same three words", ok));
    }
    // Nobody is signed in to Claude Code here, and a made-up sign-in can't finish, so it's skipped once
    // it has shown its link.
    const signing = said.split("Ctrl-C skips this.")[1];
    if (!skipped && signing !== undefined && signing.includes("http")) {
      skipped = true;
      setTimeout(() => c.stdin?.write("\x03"), 3000);
    }
  };
  c.stdout?.on("data", read);
  c.stderr?.on("data", read);
  const ended = new Promise<void>((done) => c.on("close", () => done()));
  await Promise.race([
    until("join goes on running", 120, () =>
      run.output.said.includes("Standing by for your agents."),
    ),
    ended,
  ]);
  return run;
}

/** `command` at a terminal, which goes on running until it's stopped. */
async function runs(name: string, command: string): Promise<Running> {
  const c = terminal(command);
  const run = keeps(name, command, c);
  const read = (d: Buffer): void => {
    run.output.said += stripVTControlCharacters(
      d.toString().replaceAll("\r", ""),
    );
  };
  c.stdout?.on("data", read);
  c.stderr?.on("data", read);
  await until(`${name}: it's running`, 60, () =>
    run.output.said.includes("Standing by for your agents."),
  );
  return run;
}

/** What explains a failure: Claude Code's sessions and logs, githost-runner's, the agent's conversation. */
async function explain(): Promise<void> {
  const list = await types(
    "Claude Code's sessions",
    "claude agents 2>&1 | head -40",
  );
  for (const id of new Set(list.said.match(/\b[0-9a-f]{8}\b/g) ?? []))
    await types(`its log of ${id}`, `claude logs ${id} 2>&1 | tail -40`);
  console.log(
    `--- what githost-runner said\n${last?.said().slice(-6000) ?? "(it wasn't run)"}\n`,
  );
  await types(
    "the conversations Claude Code kept",
    `for f in $(ls -t ~/.claude/projects/*/*.jsonl 2>/dev/null | head -4); do echo "== $f"; tail -c 3000 "$f"; echo; done`,
  );
}
