// githost-runner in the background of a real computer, started by launchd on a Mac and by systemd on
// Linux: `join`'s question at a terminal, `start`, `stop`, and `leave`, and that asking any command for help
// only ever prints. githost is made up here, and
// no agent runs: what's tried is what a person types and what the computer does.
//
//   GITHOSTD=<the installed program> node tests/runner/service.ts
//
// It changes this account's own services and home folder, so it runs only on GitHub's machines, which
// are thrown away after. The computer needs Claude Code and its sandbox, or `join` doesn't ask.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const program = process.env.GITHOSTD;
if (process.env.GITHUB_ACTIONS !== "true" || program === undefined)
  throw new Error(
    "service.ts changes the account it runs in: it's for GitHub's machines, with GITHOSTD",
  );
const home = join(homedir(), ".githost-runner");
if (existsSync(home)) throw new Error(`${home} is already there`);
const mac = process.platform === "darwin";
/** Where Claude Code keeps which folders are trusted. */
const claudes = join(
  process.env.CLAUDE_CONFIG_DIR ?? homedir(),
  ".claude.json",
);
const file = mac
  ? join(homedir(), "Library/LaunchAgents/ai.githost.runner.plist")
  : join(homedir(), ".config/systemd/user/githost-runner.service");

let failed = 0;
function check(what: string, ok: boolean, saw = ""): void {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : `\n     ${saw}`}`);
  if (!ok) failed += 1;
}

/** A githost that knows one computer, until it leaves. */
const credential = "ghn_made_up_for_this_trial"; // secrets-ok
const at = { joined: true, down: false }; // `down`: it answers nothing well
let asked = 0;
const githost = createServer((req, res) => {
  req.resume();
  const answer = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (at.down) return answer(500, { error: "made up" });
  // Joining with a code: any code, and the page has said yes by the time it's collected.
  if (req.url === "/api/runner/join")
    return answer(200, {
      join: "j1",
      account: "trial",
      words: ["amber", "otter", "field"],
      expires_in: 60,
    });
  if (req.url === "/api/runner/join/answer") return answer(204, null);
  if (req.url === "/api/runner/join/collect") {
    at.joined = true;
    return answer(200, { state: "joined", id: "r1", token: credential });
  }
  if (!at.joined || req.headers.authorization !== `Bearer ${credential}`)
    return answer(401, { error: "unknown runner" });
  if (req.method === "DELETE") {
    at.joined = false;
    return answer(200, {});
  }
  if (req.url === "/api/runner/jobs/take") {
    asked += 1;
    setTimeout(() => answer(200, { job: null }), 1000);
    return;
  }
  if (req.url === "/api/runner")
    return answer(200, {
      id: "r1",
      name: "trial",
      capacity: 2,
      mcp_url: `${host}/mcp`,
      sessions: [],
    });
  return answer(200, {});
});
await new Promise<void>((done) => githost.listen(0, "127.0.0.1", () => done()));
const address = githost.address();
if (address === null || typeof address === "string") throw new Error("no port");
const host = `http://127.0.0.1:${String(address.port)}`;

/** Asynchronous, since githost is in this process and the program asks it. */
async function run(
  ...args: string[]
): Promise<{ code: number | null; said: string }> {
  const c = spawn(program ?? "", args, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let said = "";
  for (const out of [c.stdout, c.stderr])
    out.on("data", (d: Buffer) => (said += d.toString()));
  // `run` goes on until it's stopped, and nothing else here takes this long.
  const late = setTimeout(() => c.kill("SIGKILL"), 60_000);
  const code = await new Promise<number | null>((done) => c.on("close", done));
  clearTimeout(late);
  return { code, said };
}

/** `join` with a code at a terminal, as a person has it: yes to the account, then `answer` about running in the background. */
async function joins(answer: string): Promise<string> {
  const args = ["join", "TRIA-LCOD-E123", "--host", host];
  const c = spawn(
    mac ? "sh" : "script",
    mac
      ? // A Mac's script refuses a socket for its input, which is what this gets; a shell's pipe it takes.
        ["-c", 'cat | script -q /dev/null "$0" "$@"', program ?? "", ...args]
      : ["-qec", [program as string, ...args].join(" "), "/dev/null"],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  let said = "";
  let answered = 0;
  let typed = 0;
  c.stdout.on("data", (d: Buffer) => {
    said += d.toString();
    const asked = said.split("[y/N]").length - 1;
    if (asked === 1 && answered === 0) {
      answered = 1;
      setTimeout(() => c.stdin.write("y\n"), 300);
    }
    if (asked === 2 && answered === 1) {
      answered = 2;
      setTimeout(() => {
        c.stdin.write(answer);
        typed = said.length;
      }, 300);
    }
    // Nothing more is typed, so `cat` ends, but only once join has said what follows the answer: a
    // Mac's script can pass on the end of its input ahead of what came just before it.
    if (typed > 0 && said.length > typed && !c.stdin.writableEnded)
      c.stdin.end();
  });
  const late = setTimeout(() => c.kill(), 90_000);
  await new Promise((done) => c.on("close", done));
  clearTimeout(late);
  return said;
}

/** The program's process, while it runs in the background. */
function pid(): string {
  const ask = (cmd: string, ...args: string[]): string =>
    spawnSync(cmd, args, { encoding: "utf8" }).stdout;
  const said = mac
    ? ask(
        "launchctl",
        "print",
        `gui/${String(process.getuid?.())}/ai.githost.runner`,
      )
    : ask("systemctl", "--user", "show", "githost-runner", "-p", "MainPID");
  const n = /(?:\tpid = |MainPID=)(\d+)/.exec(said)?.[1] ?? "0";
  return n === "0" ? "" : n;
}

/** Whether it asks githost for work, within a few seconds. */
async function works(): Promise<boolean> {
  const was = asked;
  for (let i = 0; i < 100; i += 1) {
    if (asked > was + 1) return true;
    await sleep(200);
  }
  return false;
}

/** What a person would mind losing: whether this computer is on githost, what runs, and the files. */
function standing(): string {
  const read = (f: string): string =>
    existsSync(f) ? readFileSync(f, "utf8") : "(none)";
  const trusted = JSON.parse(
    existsSync(claudes) ? readFileSync(claudes, "utf8") : "{}",
  ) as { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> };
  return JSON.stringify(
    {
      onGithost: at.joined,
      runs: pid(),
      startsAtSignIn: read(file),
      config: read(join(home, "config.json")),
      credential: existsSync(join(home, "runner-token")),
      home: existsSync(home),
      trusted: Object.entries(trusted.projects ?? {})
        .filter(([, v]) => v.hasTrustDialogAccepted === true)
        .map(([k]) => k)
        .sort(),
    },
    null,
    2,
  );
}

const COMMANDS = ["join", "run", "start", "stop", "status", "leave", "trust"];
/** What only githost-runner's own sessions, git and the container's image run. */
const INTERNAL = ["guard", "credential", "token", "container"];

/** Every command asked for help, or given something it doesn't know, does nothing but answer. */
async function onlyAnswers(when: string): Promise<void> {
  const before = standing();
  const asks = [[], ...COMMANDS.map((c) => [c])].flatMap((c) => [
    [...c, "--help"],
    [...c, "-h"],
  ]);
  for (const args of [
    ...asks,
    // After an option that takes a value, it's still a question.
    ["leave", "--home", "--help"],
    ["join", "TRIA-LCOD-E123", "--host", "--help"],
  ]) {
    const { code, said } = await run(...args);
    check(
      `${when}: \`${args.join(" ")}\` explains itself`,
      code === 0 && said.includes("githost-runner") && !said.includes("[y/N]"),
      `exit ${String(code)}: ${said}`,
    );
  }
  for (const args of [
    ...COMMANDS.map((c) => [c, "--no-such-option"]),
    ...COMMANDS.filter((c) => c !== "join").map((c) => [c, "no-such-word"]),
    ["no-such-command"],
    ["leave", "--home"],
  ]) {
    const { code, said } = await run(...args);
    check(
      `${when}: \`${args.join(" ")}\` is refused, and says what it didn't take`,
      code !== null && code !== 0 && said.includes(args.at(-1) ?? ""),
      `exit ${String(code)}: ${said}`,
    );
  }
  const after = standing();
  check(
    `${when}: and nothing changed`,
    after === before,
    `${before}\n${after}`,
  );
}

check("nothing is joined yet", !existsSync(home));
await onlyAnswers("not joined");
let r = await run("--help");
check(
  "help is for a person: the commands they'd use, and where the guide is",
  COMMANDS.every((c) => r.said.includes(c)) &&
    !INTERNAL.some((c) =>
      new RegExp(`^\\s*(githost-runner )?${c}\\b`, "m").test(r.said),
    ) &&
    r.said.includes("docs/using/agents"),
  r.said,
);
console.log(r.said);
const alone = await run();
check(
  "and with no command at all, it says the same",
  alone.said.includes(r.said.trim()),
  alone.said,
);
for (const c of ["status", "start", "run"]) {
  r = await run(c);
  check(
    `not joined: \`${c}\` says so, and how to join`,
    r.code !== 0 &&
      r.said.includes("githost-runner join") &&
      !r.said.includes("os error"),
    r.said,
  );
}

// No, by pressing Enter.
let said = await joins("\n");
check("join asks at a terminal", said.includes("[y/N]"), said);
check("the credential isn't shown", !said.includes(credential), said);
check("Enter is a no: nothing starts by itself", !existsSync(file), said);
check(
  "and it says how to start it",
  said.includes("githost-runner start"),
  said,
);
check("and nothing runs", pid() === "");

r = await run("stop");
check("stop, with nothing to stop, says so", r.code !== 0, r.said);

// Changing their mind.
r = await run("start");
check(
  "start: it runs, and asks for work",
  r.code === 0 && (await works()),
  r.said,
);
console.log(r.said);
const first = pid();
const text = readFileSync(file, "utf8");
check(
  "it's started by a path an upgrade keeps",
  text.includes(program) && !text.includes("Cellar/githost-runner"),
  text,
);
r = await run("start");
check(
  "start again, as after an upgrade: a new process",
  r.code === 0 && pid() !== "" && pid() !== first,
  `${first} ${pid()} ${r.said}`,
);
await onlyAnswers("joined and running");
check("and it still asks for work", await works());
r = await run("stop");
check(
  "stop: it's stopped, and won't start at sign-in",
  r.code === 0 && pid() === "" && !existsSync(file),
  r.said,
);

// Joined already, it refuses another code; so it leaves first, and joins again.
r = await run("leave");
check(
  "leave, with nothing in the background",
  r.code === 0 && !at.joined,
  r.said,
);

// Yes.
said = await joins("y\n");
check("yes: it runs, and asks for work", pid() !== "" && (await works()), said);

at.down = true;
r = await run("leave");
check(
  "leave, with githost down: it doesn't leave, and runs on",
  r.code === 1 && pid() !== "" && existsSync(file),
  r.said,
);
at.down = false;
check("and asks for work again", await works());

r = await run("leave");
check(
  "leave: it's off githost, stopped, and won't start at sign-in",
  r.code === 0 && !at.joined && pid() === "" && !existsSync(file),
  r.said,
);
check(
  "and its credential is gone",
  !existsSync(join(home, "runner-token")),
  r.said,
);
console.log(r.said);

if (failed > 0) {
  const log = mac
    ? existsSync(join(home, "service.log"))
      ? readFileSync(join(home, "service.log"), "utf8")
      : "(no log)"
    : spawnSync(
        "journalctl",
        ["--user", "-u", "githost-runner", "--no-pager", "-n", "60"],
        { encoding: "utf8" },
      ).stdout;
  console.log(log);
}
console.log(failed === 0 ? "all ok" : `${String(failed)} failed`);
process.exit(failed === 0 ? 0 : 1);
