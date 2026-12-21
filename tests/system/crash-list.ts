// What githostd's crash finding rests on, read from the real Claude Code on this computer (githost#240):
// a session whose process is killed in the middle of a command is left out of `stopped` in Claude
// Code's own list (`claude agents --json`), and one its person stops with `claude stop` reads `stopped`.
// githostd tells the two apart by that alone (runner.rs, the tick's `stopped_there`).
//
// It needs no githost, so it runs where githost can't be served, as on Windows: walk-crash.ts --native
// walks the whole of it, with githost, on Linux and on a Mac. Claude Code talks to the stand-in model
// (tests/runner/container/stand-in.ts) with a made-up token, in a folder of its own that's removed after.
//
// It leaves Claude Code's own background service running, as using Claude Code does, so it's run on a
// machine that's thrown away (.github/workflows/crash.yml) rather than a person's own.
//
//   node tests/system/crash-list.ts
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { standIn } from "../runner/container/stand-in.ts";

/** A command that runs for minutes: Claude Code refuses a standalone `sleep`. */
const LONG = `RUN node -e "setTimeout(() => {}, 300000)"`;

type Row = {
  id?: string;
  name?: string;
  pid?: number;
  status?: string;
  state?: string;
};

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));
const began = Date.now();
const clock = (): string =>
  `${((Date.now() - began) / 1000).toFixed(1).padStart(6)} s`;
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
  void standIn.handle(req, res, path);
});
await new Promise<void>((ok) => claudeApi.listen(0, "127.0.0.1", ok));

/** Its real path: Claude Code trusts a folder by that, and a Mac's temporary folder is a link. */
const root = realpathSync(mkdtempSync(join(tmpdir(), "crash-list-")));
const config = join(root, "claude");
const work = join(root, "work");
mkdirSync(config);
mkdirSync(work);
/** Claude Code names a folder with `/` between its names on Windows too (githostd's trust.rs). */
const key = work.replaceAll("\\", "/");
writeFileSync(
  join(config, ".claude.json"),
  JSON.stringify({
    numStartups: 1,
    hasCompletedOnboarding: true,
    projects: {
      [key]: { hasTrustDialogAccepted: true },
      [work]: { hasTrustDialogAccepted: true },
    },
  }),
);
const env: NodeJS.ProcessEnv = {
  ...process.env,
  CLAUDE_CONFIG_DIR: config,
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${String((claudeApi.address() as AddressInfo).port)}`,
  CLAUDE_CODE_OAUTH_TOKEN: "made-up",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_AUTOUPDATER: "1",
};
const claude = (args: string[]): string =>
  execFileSync("claude", args, {
    env,
    cwd: work,
    encoding: "utf8",
    timeout: 120_000,
  });
const list = (): Row[] =>
  JSON.parse(claude(["agents", "--json", "--all"])) as Row[];
/** Its row, by its name: `--bg` names its own session id. */
const rowOf = (name: string): Row | undefined =>
  list().find((r) => r.name === name);
const shown = (r: Row | undefined): string =>
  r === undefined
    ? "not listed"
    : `state ${String(r.state)}, status ${String(r.status)}, pid ${String(r.pid)}`;

/** A background session, as githostd starts one (harness.rs `start`), in its turn's command. */
async function inACommand(name: string): Promise<Row> {
  const calls = standIn.answers.length;
  claude([
    "--bg",
    LONG,
    "--name",
    name,
    "--no-chrome",
    "--permission-mode",
    "acceptEdits",
    "--allowedTools",
    "Bash",
  ]);
  for (let i = 0; i < 120; i++) {
    const r = rowOf(name);
    const ran = standIn.answers.slice(calls).some((a) => "command" in a);
    if (ran && r?.pid !== undefined) {
      // The model has asked for the command; give Claude Code a moment to be running it.
      await sleep(3_000);
      const now = rowOf(name) ?? r;
      console.log(`${clock()}  ${name}, in its command: ${shown(now)}`);
      return now;
    }
    await sleep(1_000);
  }
  throw new Error(
    `${name} never ran its command: ${shown(rowOf(name))}; the model answered ${JSON.stringify(standIn.answers.slice(calls))}`,
  );
}

try {
  console.log(`claude ${claude(["--version"]).trim()} on ${process.platform}`);

  // A crash: its process killed, as githost's walk and an out-of-memory kill do.
  const crashed = await inACommand("crashed");
  if (crashed.pid !== undefined) process.kill(crashed.pid, "SIGKILL");
  console.log(`${clock()}  killed ${String(crashed.pid)}`);
  const seen: string[] = [];
  let firstAfter: Row | undefined;
  for (let i = 0; i < 20; i++) {
    await sleep(1_000);
    const r = rowOf("crashed");
    firstAfter ??= r;
    const s = shown(r);
    if (seen.at(-1) !== s) {
      seen.push(s);
      console.log(`${clock()}  crashed: ${s}`);
    }
  }
  check(
    `killed, it isn't listed as stopped (${shown(firstAfter)})`,
    firstAfter !== undefined && firstAfter.state !== "stopped",
  );
  check(
    "nor at any time in the 20 s after",
    !seen.some((s) => s.startsWith("state stopped")),
  );
  try {
    claude(["stop", crashed.id ?? ""]);
  } catch (e) {
    console.log(`(stopping the crashed one: ${String(e)})`);
  }

  // Its person's own stop.
  const stopped = await inACommand("stopped");
  claude(["stop", stopped.id ?? ""]);
  let after: Row | undefined;
  for (let i = 0; i < 20; i++) {
    await sleep(1_000);
    after = rowOf("stopped");
    if (after?.state === "stopped") break;
  }
  check(
    `stopped by \`claude stop\`, it's listed as stopped (${shown(after)})`,
    after?.state === "stopped",
  );
} catch (e) {
  failed = true;
  console.error(e);
} finally {
  try {
    console.log("## claude agents\n" + claude(["agents", "--json", "--all"]));
  } catch (e) {
    console.error("cleaning up:", e);
  }
  claudeApi.close();
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    // On Windows, Claude Code's background service may still hold it open.
    console.error("removing its folder:", e);
  }
}
console.log(failed ? "\nCRASH LIST FAILED" : "\nCRASH LIST OK");
process.exit(failed ? 1 : 0);
