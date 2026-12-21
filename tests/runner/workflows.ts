// Workflow jobs on a person's own computer, walked (githost#463; docs/using/ci.md, "On your own computer"):
// a real githost-runner, a served githost, and builds people offer a computer for. On a Mac that's a Rust
// crate from crates.io with the person's own toolchain, and an Xcode build, signed ad hoc and tested.
//
//   GITHOST_PREBUILT=<dir> GITHOSTD=<githost-runner> node tests/runner/workflows.ts
//
// The computer is added and offered through githost's own pages, as a person signed in. A job there runs as
// whoever runs this and writes to their home folder, so it runs only on GitHub's machines (computers.yml).
import {
  execFileSync,
  spawn,
  spawnSync,
  type ChildProcess,
} from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { joinComputer, writeRunnerHome } from "./join.ts";

if (process.env["GITHUB_ACTIONS"] !== "true")
  throw new Error(
    "workflows.ts runs jobs as whoever runs it: GitHub's machines only",
  );
const githostRunner = process.env["GITHOSTD"];
if (githostRunner === undefined) throw new Error("GITHOSTD names no program");
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const mac = process.platform === "darwin";
const tmp = mkdtempSync(join(tmpdir(), "computer-walk-"));
const home = join(tmp, "runner-home");
const PORT = await servePort();
const BASE = `http://127.0.0.1:${String(PORT)}`;
const CLAIM = randomBytes(24).toString("hex");
const PERSON = "ada";
const COMPUTER = "studio";
/** Left in the person's home folder, for a job to read: jobs run as them. */
const mark = join(homedir(), ".computer-walk");

let failed = 0;
function check(what: string, ok: boolean, saw = ""): void {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok ? "" : `\n     ${saw}`}`);
  if (!ok) failed += 1;
}
const field = (v: unknown, k: string): unknown => Reflect.get(Object(v), k);
const rows = (v: unknown, k: string): readonly unknown[] => {
  const l = field(v, k);
  return Array.isArray(l) ? l : [];
};

// ---- what the repository holds

const LABELS = mac
  ? `[self-hosted, macOS, ${process.arch === "arm64" ? "ARM64" : "X64"}]`
  : "[self-hosted, Linux]";
const RUST = `name: Rust
on: {push: {branches: [main]}}
jobs:
  build:
    runs-on: ${LABELS}
    steps:
      - uses: actions/checkout@v4
      - run: cargo test && cargo build --release && ./target/release/walk
      - run: echo "me=$(id -un) home=$HOME mark=$(cat "$HOME/.computer-walk")"
`;
const XCODE = `name: Xcode
on: {push: {branches: [main]}}
jobs:
  build:
    runs-on: ${LABELS}
    steps:
      - uses: actions/checkout@v4
      - run: xcodebuild -version
      - working-directory: mac
        run: xcodebuild -scheme Walk -destination 'platform=macOS' -derivedDataPath build test
      - working-directory: mac
        run: |
          f=$(find build/Build/Products -name walk -type f -perm +111 | head -1)
          codesign --force --sign - "$f" && codesign --verify --verbose "$f" && "$f"
`;
const LONG = `name: Long
on: workflow_dispatch
jobs:
  long:
    runs-on: self-hosted
    steps: [{run: "echo began; sleep 600"}]
`;
const files: Readonly<Record<string, string>> = {
  "Cargo.toml": `[package]
name = "walk"
version = "0.1.0"
edition = "2024"

[dependencies]
serde = { version = "1", features = ["derive"] }
serde_json = "1"
`,
  "src/main.rs": `#[derive(serde::Serialize)]
struct Built { by: &'static str }
fn main() { println!("{}", serde_json::to_string(&Built { by: "cargo" }).unwrap()); }
#[test]
fn it_serializes() { assert_eq!(serde_json::to_string(&Built { by: "x" }).unwrap(), "{\\"by\\":\\"x\\"}"); }
`,
  ".github/workflows/rust.yml": RUST,
  ".github/workflows/long.yml": LONG,
  ...(mac
    ? {
        ".github/workflows/xcode.yml": XCODE,
        "mac/Package.swift": `// swift-tools-version:5.9
import PackageDescription
let package = Package(name: "Walk", products: [.executable(name: "walk", targets: ["walk"])], targets: [
  .target(name: "WalkKit"),
  .executableTarget(name: "walk", dependencies: ["WalkKit"]),
  .testTarget(name: "WalkKitTests", dependencies: ["WalkKit"]),
])
`,
        "mac/Sources/WalkKit/Walk.swift": `public func built() -> String { "built by Xcode" }\n`,
        "mac/Sources/walk/main.swift": `import WalkKit\nprint(built())\n`,
        "mac/Tests/WalkKitTests/WalkTests.swift": `import XCTest
@testable import WalkKit
final class WalkTests: XCTestCase { func testBuilt() { XCTAssertEqual(built(), "built by Xcode") } }
`,
      }
    : {}),
};

// ---- githost, the person and their computer

const idp = await claimIdp(BASE, [PERSON]);
const served: string[] = [];
const serve = spawn("pnpm", ["serve:system"], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(PORT),
    ACCEPTANCE_TOKEN: randomBytes(16).toString("hex"),
    ADMIN_CLAIM: CLAIM,
    ...idp.env,
  },
  stdio: ["ignore", "pipe", "pipe"],
  detached: true,
});
let runner: ChildProcess | undefined;
const said: string[] = [];

function end(): void {
  runner?.kill("SIGKILL");
  if (serve.pid !== undefined)
    try {
      process.kill(-serve.pid, "SIGTERM");
    } catch {
      // Gone already.
    }
  rmSync(mark, { force: true });
}

async function until(
  what: string,
  secs: number,
  f: () => unknown,
): Promise<boolean> {
  const by = Date.now() + secs * 1000;
  while (Date.now() < by) {
    if ((await f()) === true) return true;
    await sleep(1000);
  }
  check(what, false, `not within ${String(secs)} s`);
  return false;
}

async function walk(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    createInterface({ input: serve.stderr }).on("line", (l) => served.push(l));
    createInterface({ input: serve.stdout }).on("line", (l) => {
      served.push(l);
      if (l.includes("ready")) resolve();
    });
    serve.on("exit", (c) => {
      reject(new Error(`serve exited ${String(c)}`));
    });
  });
  const { token, session } = await claimFirstAdminSession(BASE, CLAIM, PERSON);
  const api = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<string> => {
    const r = await fetch(`${BASE}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: body === undefined ? null : JSON.stringify(body),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return text;
  };
  const page = async (
    path: string,
    form?: Readonly<Record<string, string>>,
  ): Promise<string> => {
    const r = await fetch(`${BASE}${path}`, {
      method: form === undefined ? "GET" : "POST",
      headers: { cookie: `githost_session=${session}`, origin: BASE },
      body: form === undefined ? null : new URLSearchParams(form),
    });
    return r.text();
  };

  const repo = async (name: string): Promise<string> => {
    const made: unknown = JSON.parse(
      await api("POST", "/user/repos", { name }),
    );
    return String(field(made, "full_name"));
  };
  const app = await repo("app");
  const other = await repo("other");

  const joined = await joinComputer(BASE, { session, name: COMPUTER });
  writeRunnerHome(home, {
    host: BASE,
    token: joined.token,
    account: joined.account,
  });
  writeFileSync(mark, "read-as-the-person");
  const computer = `/settings/runners/${joined.id}`;

  // A stand-in for Claude Code: this walk starts no agent.
  const stand = join(tmp, "stand-ins");
  mkdirSync(stand);
  copyFileSync(
    join(root, "crates/githostd/tests/fake-claude.ts"),
    join(stand, "fake-claude.ts"),
  );
  writeFileSync(
    join(stand, "claude"),
    `#!/bin/sh\nexec '${process.execPath}' '${join(stand, "fake-claude.ts")}' "$@"\n`,
    { mode: 0o755 },
  );
  const start = (): ChildProcess => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${stand}:${process.env["PATH"] ?? ""}`,
      CLAUDE_CONFIG_DIR: join(tmp, "claude"),
    };
    // What GitHub's own machine sets would pass for the job's: a person's computer has none of it.
    for (const k of Object.keys(env))
      if (/^(GITHUB_|RUNNER_|ACTIONS_|CI$)/.test(k)) delete env[k];
    const c = spawn(githostRunner as string, ["--home", home], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const s of [c.stdout, c.stderr])
      createInterface({ input: s }).on("line", (l) => {
        said.push(l);
        console.log(`     | ${l}`);
      });
    return c;
  };
  runner = start();
  await until(
    "githost-runner reports what it is",
    90,
    async () =>
      (await page(computer)).includes("macOS on") ||
      (await page(computer)).includes("Linux on"),
  );

  // The offer: read, then agreed to.
  const words = `Workflows in ${app} will run on this computer as you. Anyone who can push there can change what they run.`;
  check(
    "the offer says what it gives before the yes",
    (await page(`${computer}?offer=${encodeURIComponent(app)}`)).includes(
      words,
    ),
  );
  await page(computer, {
    action: "workflows-offer",
    id: joined.id,
    repo: app,
  });
  check(
    "the computer's page says it beside the repository afterward",
    (await page(computer)).includes(words),
  );

  // Started again, it says whose jobs it takes.
  runner.kill("SIGINT");
  await new Promise((r) => runner?.once("exit", r));
  runner = start();
  await until("it lists the repositories as it starts", 60, () =>
    said.some((l) => l.includes("Workflow jobs run here") && l.includes(app)),
  );

  const push = (to: string): void => {
    const work = join(tmp, to.replace("/", "-"));
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(work, f)), { recursive: true });
      writeFileSync(join(work, f), text);
    }
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: work,
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: PERSON,
          GIT_AUTHOR_EMAIL: "ada@example.invalid",
          GIT_COMMITTER_NAME: PERSON,
          GIT_COMMITTER_EMAIL: "ada@example.invalid",
        },
      });
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-qm", "Builds");
    git(
      "push",
      "-q",
      `${BASE.replace("://", `://${PERSON}:${token}@`)}/${to}.git`,
      "main",
    );
  };
  interface Ended {
    readonly job: string;
    readonly conclusion: unknown;
    readonly log: string;
  }
  const latest = async (
    of: string,
    name: string,
  ): Promise<{ readonly run: unknown; readonly job: unknown } | undefined> => {
    const run = rows(
      JSON.parse(await api("GET", `/repos/${of}/actions/runs`)),
      "workflow_runs",
    ).find((r) => field(r, "name") === name);
    if (run === undefined) return undefined;
    const job = rows(
      JSON.parse(
        await api(
          "GET",
          `/repos/${of}/actions/runs/${String(field(run, "id"))}/jobs`,
        ),
      ),
      "jobs",
    )[0];
    return { run, job };
  };
  const ended = async (
    of: string,
    name: string,
    secs: number,
  ): Promise<Ended | undefined> => {
    let at: Awaited<ReturnType<typeof latest>>;
    const done = await until(`${of}'s ${name} ends`, secs, async () => {
      at = await latest(of, name);
      return field(at?.job, "status") === "completed";
    });
    if (!done) {
      console.log(JSON.stringify(at, null, 1));
      return undefined;
    }
    const job = String(field(at?.job, "id"));
    return {
      job,
      conclusion: field(at?.job, "conclusion"),
      log: await api("GET", `/repos/${of}/actions/jobs/${job}/logs`).catch(
        String,
      ),
    };
  };

  push(app);
  const rust = await ended(app, "Rust", 900);
  if (rust !== undefined) {
    const { log } = rust;
    check(
      "a Rust build passes on it",
      rust.conclusion === "success" && log.includes('{"by":"cargo"}'),
      log.slice(-3000),
    );
    check(
      "it ran as the person, with their home folder",
      log.includes("mark=read-as-the-person"),
      log.slice(-1500),
    );
    check(
      "its log names the computer",
      log.includes(COMPUTER),
      log.slice(0, 800),
    );
    const run = String(field((await latest(app, "Rust"))?.run, "id"));
    check(
      "its page names the computer",
      (await page(`/${app}/actions/runs/${run}/job/${rust.job}`)).includes(
        COMPUTER,
      ),
    );
    check(
      "githost-runner said one line as it started and one as it ended",
      ["started", "ended"].every(
        (w) =>
          said.filter(
            (l) =>
              l.startsWith(`Workflow job ${w}: `) &&
              l.includes("rust.yml") &&
              l.includes(rust.job),
          ).length === 1,
      ),
      said.join("\n"),
    );
  }
  if (mac) {
    const xcode = await ended(app, "Xcode", 1200);
    if (xcode !== undefined)
      check(
        "an Xcode build is tested, signed and run on it",
        xcode.conclusion === "success" &&
          xcode.log.includes("TEST SUCCEEDED") &&
          xcode.log.includes("built by Xcode"),
        xcode.log.slice(-4000),
      );
  }

  // A repository nobody offered it to.
  push(other);
  const unoffered = await ended(other, "Rust", 120);
  if (unoffered !== undefined)
    check(
      "a repository it isn't offered to never reaches it",
      unoffered.conclusion === "failure" &&
        !said.some((l) => l.includes(`${other} `)),
      said.join("\n"),
    );

  // Taken off while a job runs there.
  const long = async (): Promise<void> => {
    await api("POST", `/repos/${app}/actions/workflows/long.yml/dispatches`, {
      ref: "main",
    });
  };
  const running = (after: number) =>
    until("the long job starts there", 120, () =>
      said
        .slice(after)
        .some(
          (l) => l.startsWith("Workflow job started") && l.includes("long"),
        ),
    );
  let from = said.length;
  await long();
  await running(from);
  runner.kill("SIGINT");
  const code = await new Promise((r) => runner?.once("exit", r));
  const stopped = await ended(app, "Long", 60);
  check(
    "stopping githost-runner cancels its job at once",
    stopped?.conclusion === "cancelled",
    `${String(stopped?.conclusion)}; githost-runner exited ${String(code)}`,
  );

  runner = start();
  from = said.length;
  await sleep(5000);
  await long();
  await running(from);
  const repoId = /name="repoId" value="(\d+)"/.exec(
    await page(
      `${computer}?confirm=workflows-${String(field(JSON.parse(await api("GET", `/repos/${app}`)), "id"))}`,
    ),
  )?.[1];
  check("the page asks before taking a repository off", repoId !== undefined);
  await page(computer, {
    action: "workflows-withdraw",
    id: joined.id,
    repoId: repoId ?? "",
    repo: app,
  });
  await until("taking the repository off stops its job there", 90, () =>
    said
      .slice(from)
      .some((l) => l.startsWith("Workflow job ended") && l.includes("long")),
  );
  const off = await ended(app, "Long", 30);
  check(
    "and githost says the job was cancelled",
    off?.conclusion === "cancelled",
    String(off?.conclusion),
  );
  const left = ["work", "jobs"].flatMap((d) => {
    const at = join(home, "workflows", d);
    return existsSync(at) ? readdirSync(at) : [];
  });
  check("no job's folder is left", left.length === 0, left.join(" "));
  const sleeps = spawnSync("pgrep", ["-f", "sleep 600"], { encoding: "utf8" });
  check(
    "nor anything a job started",
    sleeps.stdout.trim() === "",
    sleeps.stdout,
  );
}

try {
  console.log(`${hostname()}: ${process.platform} ${process.arch}`);
  await walk();
} catch (e) {
  check("the walk finishes", false, e instanceof Error ? e.message : String(e));
} finally {
  if (failed > 0) console.log(served.slice(-80).join("\n"));
  end();
  await idp.close();
}
process.exit(failed === 0 ? 0 : 1);
