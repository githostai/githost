// One agent in two real, interactive Claude Code windows on one computer (githost#315), typed into
// at a terminal as a person would: open A, open B, type in A again, then in B. At each step it checks
// that the agent is live in the window last typed in, that a message reaches that window and no
// other, and that a commit made through githost's tools names that window's run.
//
//   node plugins/githost/test/two-windows.ts
//
// Needs `claude` on PATH (or CLAUDE=<path>), python3 with a pseudo-terminal, and no network: githost
// is the plugin's MCP stand-in (stub.ts) and the model is made up (made-up-model.ts). The stand-in keeps the
// windows the way the Account and the Inbox do; apps/auth's machine tests and apps/repo's Inbox
// tests hold githost to the same. .github/workflows/two-windows.yml runs it on GitHub's machines,
// since a sandbox without a terminal can't. Prints what each window showed, and fails on the
// first thing that doesn't hold.

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startModel } from "./made-up-model.ts";
import { startStub, type StubLine } from "./stub.ts";

const CLAUDE = process.env.CLAUDE ?? "claude";
const PLUGIN = realpathSync(join(import.meta.dirname, ".."));

// ---- a window: Claude Code at a pseudo-terminal, typed into on a schedule ----
// A small Python driver (as crates/githostd/tests/claude.rs's probe has), since Node has no terminal of
// its own. It types each [seconds, text] when its time comes, and keeps everything the window showed.

const DRIVER = String.raw`
import os, pty, sys, time, json, select, fcntl, termios, struct
out, plan, total = sys.argv[1], json.loads(sys.argv[2]), float(sys.argv[3])
cmd = sys.argv[4:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(cmd[0], cmd)
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 160, 0, 0))
buf = b""
start = time.time()
i = 0
while time.time() - start < total:
    r, _, _ = select.select([fd], [], [], 0.2)
    if r:
        try:
            d = os.read(fd, 65536)
        except OSError:
            break
        if not d:
            break
        buf += d
        if b"\x1b[6n" in d:
            os.write(fd, b"\x1b[1;1R")
    if i < len(plan) and time.time() - start >= plan[i][0]:
        os.write(fd, plan[i][1].encode())
        buf += ("\n<<TYPED %r at %.0fs>>\n" % (plan[i][1], time.time() - start)).encode()
        i += 1
    open(out, "wb").write(buf)
try:
    os.kill(pid, 9)
except Exception:
    pass
open(out, "wb").write(buf)
`;

/** What a terminal showed, without its escape sequences. */
function plain(shown: string): string {
  let s = "";
  let esc = false;
  for (const ch of shown) {
    if (esc) {
      if (/[A-Za-z~]/.test(ch)) esc = false;
      continue;
    }
    if (ch === "\u001b") {
      esc = true;
      continue;
    }
    if (ch === "\n" || ch >= " ") s += ch;
  }
  return s;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const base = mkdtempSync(join(tmpdir(), "two-windows-"));
  const config = join(base, "config");
  const work = join(base, "work");
  mkdirSync(config);
  mkdirSync(work);
  // One computer: both windows share Claude Code's config, as two terminals on one laptop do.
  writeFileSync(
    join(config, ".claude.json"),
    JSON.stringify({
      numStartups: 1,
      hasCompletedOnboarding: true,
      projects: { [realpathSync(work)]: { hasTrustDialogAccepted: true } },
    }),
  );
  const stub = await startStub();
  const { url: model } = await startModel();
  const driver = join(base, "drive.py");
  writeFileSync(driver, DRIVER);
  const mcp = JSON.stringify({
    mcpServers: { githost: { type: "http", url: stub.url } },
  });
  const env = {
    ...process.env,
    CLAUDE_CONFIG_DIR: config,
    ANTHROPIC_BASE_URL: model,
    CLAUDE_CODE_OAUTH_TOKEN: "made-up",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    TERM: "xterm-256color",
  };
  const commit = (branch: string) =>
    "CALL mcp__githost__commit_files " +
    JSON.stringify({
      repo: "acme/windows",
      branch,
      from: "main",
      message: branch,
      edits: [{ path: branch + ".txt", content: branch }],
    });
  // [seconds from the window's start, text]. A long text arrives as a paste, so Enter goes after it.
  const typed = (s: number, text: string): [number, string][] => [
    [s, text],
    [s + 2, "\r"],
  ];
  // A opens at 0 and B at 55; A is typed in again at 115, and B at 175. A message comes at each step
  // once its window is quiet, and a commit after it.
  const B_AT = 55;
  const plans = {
    A: [
      ...typed(10, "hello from window A"),
      ...typed(35, commit("from-a")),
      ...typed(115, "back in window A"),
      ...typed(150, commit("back-a")),
    ],
    B: [
      ...typed(10, "hello from window B"),
      ...typed(35, commit("from-b")),
      ...typed(175 - B_AT, "back in window B"),
      ...typed(210 - B_AT, commit("back-b")),
    ],
  };
  const TOTAL = 250;
  const windows: ChildProcess[] = [];
  const open = (name: "A" | "B", after: number) =>
    new Promise<void>((resolve) => {
      const p = spawn(
        "python3",
        [
          "-I",
          driver,
          join(base, name + ".screen"),
          JSON.stringify(plans[name]),
          String(TOTAL - after),
          CLAUDE,
          "--model",
          "claude-made-up",
          "--strict-mcp-config",
          "--mcp-config",
          mcp,
          "--plugin-dir",
          PLUGIN,
          "--debug-file",
          join(base, name + ".debug.log"),
          "--allowedTools",
          "mcp__githost__commit_files",
        ],
        { cwd: work, env, stdio: "inherit" },
      );
      windows.push(p);
      p.on("exit", () => resolve());
    });
  // A message for the agent that goes in at once (a mention, sent), its thread named by its mark.
  const message = (n: number): StubLine & { now: string } => ({
    thread: "msg-" + String(n),
    reason: "mention",
    reach: "send",
    subject: {
      type: "issue",
      repo: "acme/windows",
      number: n,
      title: "msg-" + String(n),
      url: `https://git.example.com/acme/windows/issues/${String(n)}`,
    },
    change: "msg-" + String(n) + " for the walker",
    now: "c" + String(n),
  });
  const say = (n: number) => {
    const { now, ...line } = message(n);
    stub.settle(line, now);
  };
  const t0 = Date.now();
  const at = (s: number) => sleep(Math.max(0, t0 + s * 1000 - Date.now()));
  const closed = [open("A", 0)];
  await at(20);
  say(1);
  await at(B_AT);
  closed.push(open("B", B_AT));
  await at(80);
  say(2);
  await at(135);
  say(3);
  await at(195);
  say(4);
  await Promise.all(closed);

  const screen = (name: string) => {
    try {
      return plain(readFileSync(join(base, name + ".screen"), "utf8"));
    } catch {
      return "";
    }
  };
  for (const name of ["A", "B"]) {
    const s = screen(name);
    console.log(
      `==== window ${name}, the last 3000 characters it showed:\n${s.slice(-3000)}\n`,
    );
  }
  console.log("begun:", JSON.stringify(stub.begun));
  console.log("moved:", JSON.stringify(stub.moved));
  console.log("taken:", JSON.stringify(stub.taken));
  console.log("acks:", JSON.stringify(stub.acks));
  console.log(
    "commits:",
    JSON.stringify(
      stub.commits.map((c) => ({ branch: c.branch, session: c.session })),
    ),
  );

  // The conversations, in the order the windows opened: A's first.
  const natives = [...new Set(stub.begun.map((b) => b.native))];
  assert.equal(natives.length, 2, "two conversations, one in each window");
  const [a, b] = natives;
  const runOf = (native: string | undefined) =>
    stub.begun.find((x) => x.native === native)?.session;
  // 1. A, B, A, B: each window's run is taken back where its person typed, one run per conversation.
  assert.deepEqual(
    stub.begun.map((x) => [x.native === a ? "A" : "B", x.again]),
    [
      ["A", false],
      ["B", false],
      ["A", true],
      ["B", true],
    ],
  );
  assert.equal(new Set(stub.begun.map((x) => x.session)).size, 2);
  const gens = stub.begun.map((x) => x.live);
  assert.deepEqual(
    gens,
    [...gens].sort((x, y) => x - y),
  );
  // Each window left heard it had moved: A at 1, B at 2, A at 3.
  for (const g of [gens[0], gens[1], gens[2]])
    assert.ok(
      stub.moved.includes(g ?? -1),
      `the window at generation ${String(g)} heard it moved`,
    );
  // 2. Each message went first to the window the agent was live in, which took it in. (One a window
  // hadn't taken in yet when the agent left it is let go, and offered again where the agent is.)
  const first = (n: number) =>
    stub.taken.find((t) => t.threads.includes("msg-" + String(n)));
  for (const [n, gen] of [
    [1, gens[0]],
    [2, gens[1]],
    [3, gens[2]],
    [4, gens[3]],
  ] as const) {
    assert.equal(
      first(n)?.live,
      gen,
      `msg-${String(n)} went first to the live window`,
    );
    assert.ok(
      stub.acks.includes(first(n)?.id ?? ""),
      `msg-${String(n)} was taken in there`,
    );
  }
  // 3. A commit names the run of the window it came from, with both windows open.
  const session = (branch: string) =>
    stub.commits.find((c) => c.branch === branch)?.session;
  assert.equal(session("from-a"), runOf(a));
  assert.equal(session("from-b"), runOf(b));
  assert.equal(session("back-a"), runOf(a));
  assert.equal(session("back-b"), runOf(b));
  // The window it left said so, in its own words.
  assert.match(screen("A"), /in another window now/);
  console.log("two windows: every check held");
  await stub.close();
  process.exit(0);
}

await main();
