// Update now, tried whole: a githost-runner that says an older version runs where the install script puts it, is told
// to update down its socket, and goes on as the newest release (githost#1177). Only the githost it answers to is a
// stand-in: the release, its sums and the program are the published ones. A copy that no install script put there is
// told too, and has to be left as it is.
//
// It's started by `join`, in a project's folder, as somebody who has just added their computer leaves it running: the
// version that comes next mustn't join again (githost#1202). So the newest release, started the same way, then has the
// one built here installed over it, and has to go on as that.
//
//   node scripts/release/try-update.ts <a githost-runner that says an older version> <the version it must become>
//
// It writes where this account's own githost-runner lives, so it runs only on GitHub's machines (update.yml, tap.yml).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Duplex } from "node:stream";

const [built, newest] = process.argv.slice(2);
if (process.env["GITHUB_ACTIONS"] !== "true")
  throw new Error(
    "This replaces this account's githost-runner: GitHub's machines only",
  );
if (built === undefined || newest === undefined)
  throw new Error("Say which program, and the version it must become");

const windows = process.platform === "win32";
const program = windows ? "githost-runner.exe" : "githost-runner";
const work = mkdtempSync(join(tmpdir(), "try-update-"));

interface Said {
  readonly versions: {
    readonly running: string;
    readonly installed?: string;
    readonly updates?: boolean;
  };
  readonly update?: {
    readonly from: string;
    readonly to?: string;
    readonly failed?: string;
  };
}

/** Where it's all started: a folder of some project's, as an editor's terminal is. */
const project = join(work, "a-project");
mkdirSync(project);
/** Where a joined computer's settings are. Moved away, this account's githost-runner has never joined. */
const OWN = join(homedir(), ".githost-runner");
assert.ok(!existsSync(OWN), "this account's githost-runner has joined already");

/** A text frame, unmasked as a server's is; all of these are short. */
const frame = (text: string): Buffer => {
  const body = Buffer.from(text);
  assert.ok(body.length < 126);
  return Buffer.concat([Buffer.from([0x81, body.length]), body]);
};

/** What a stand-in githost answers a computer that joins: its page has said yes. */
const JOINS: Readonly<Record<string, string>> = {
  "/api/runner/join":
    '{"join":"j1","account":"ada","account_type":"User","words":["amber","otter","field"],"expires_in":60}',
  "/api/runner/join/answer": "{}",
  "/api/runner/join/collect":
    '{"state":"joined","id":"rn1","token":"a-stand-ins"}',
};

/** Run `exe` against a stand-in githost, by `join` unless it has a `home` that has joined. Once it has reported, do
 *  `then`, or else tell it to update, and give its reports until one is what `done` waits for. */
async function told(
  exe: string,
  done: (said: Said) => boolean,
  { home, then }: { home?: string; then?: () => void } = {},
): Promise<Said[]> {
  const reports: Said[] = [];
  let asked = false;
  const sockets = new Set<Duplex>();
  const tell = (): void => {
    if (asked || reports.length === 0 || sockets.size === 0) return;
    asked = true;
    if (then !== undefined) return then();
    console.log("telling it to update");
    for (const s of sockets) s.write(frame('{"kind":"update"}'));
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/runner/report") {
        const said = JSON.parse(body) as Said;
        reports.push(said);
        console.log(
          "report",
          JSON.stringify({ versions: said.versions, update: said.update }),
        );
        res.end('{"stop":[],"unknown":[]}');
        tell();
      } else if (JOINS[req.url ?? ""] !== undefined) {
        console.log(req.url);
        res.end(JOINS[req.url ?? ""]);
      } else res.end('{"id":"rn1","sessions":[]}');
    });
  });
  server.on("upgrade", (req: IncomingMessage, socket: Duplex) => {
    const key = `${req.headers["sec-websocket-key"] ?? ""}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`;
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${createHash("sha1").update(key).digest("base64")}\r\n\r\n`,
    );
    sockets.add(socket);
    // It only ever sends "ping", and closes.
    socket.on("data", (d: Buffer) => {
      if ((d[0] ?? 0) === 0x81) socket.write(frame("pong"));
      else socket.end();
    });
    for (const end of ["close", "error"])
      socket.on(end, () => sockets.delete(socket));
    tell();
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const at = server.address();
  assert.ok(typeof at === "object" && at !== null);
  const host = `http://127.0.0.1:${String(at.port)}`;
  if (home !== undefined) {
    writeFileSync(join(home, "config.json"), JSON.stringify({ host }));
    writeFileSync(join(home, "runner-token"), "a-stand-ins\n", { mode: 0o600 });
  }
  const proc = spawn(
    exe,
    home === undefined
      ? ["join", "7QK2-M4XD-9TWH", "--host", host]
      : ["--home", home],
    { cwd: project, stdio: ["pipe", "inherit", "inherit"] },
  );
  proc.stdin.end("y\n");
  const ended = new Promise<never>((_, no) =>
    proc.on("exit", (code) => no(new Error(`it ended, ${String(code)}`))),
  );
  ended.catch(() => undefined);
  const enough = (async () => {
    while (!reports.some(done)) await new Promise((r) => setTimeout(r, 200));
  })();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, no) => {
    timer = setTimeout(
      () => no(new Error("nothing more in five minutes")),
      300_000,
    );
  });
  try {
    await Promise.race([enough, ended, late]);
  } finally {
    clearTimeout(timer);
    // On Windows the new one is the old one's child, so both go.
    if (windows) spawnSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"]);
    else proc.kill("SIGTERM");
    await ended.catch(() => undefined);
    server.close();
    server.closeAllConnections();
    for (const s of sockets) s.destroy();
  }
  return reports;
}

/** As the install scripts do: written beside it, then moved over it. Windows lets a running one only be renamed. */
function put(exe: string): void {
  mkdirSync(dirname(exe), { recursive: true });
  const next = `${exe}.next`;
  copyFileSync(built ?? "", next);
  chmodSync(next, 0o755);
  if (windows && existsSync(exe)) renameSync(exe, `${exe}.was`);
  renameSync(next, exe);
}

// One of Homebrew's, or anybody's own: it doesn't say it can, and told all the same, it changes nothing.
const other = join(work, "Cellar", "githost-runner", "bin", program);
put(other);
const left = await told(other, (r) => r.update !== undefined, {
  home: mkdtempSync(join(work, "home-")),
});
assert.equal(left[0]?.versions.updates, undefined);
const no = left.at(-1);
assert.ok(no !== undefined);
assert.match(
  no.update?.failed ?? "",
  /wasn't installed by githost's own install command/,
);
assert.equal(no.versions.installed, no.versions.running);
console.log("a copy no install script put there: left alone");

const exe = windows
  ? join(
      process.env["LOCALAPPDATA"] ?? "",
      "Programs",
      "githost-runner",
      program,
    )
  : join(homedir(), ".local", "bin", program);
assert.ok(!existsSync(exe), "githost-runner is installed here already");
put(exe);
const all = await told(
  exe,
  (r) => r.versions.running === newest || r.update?.failed !== undefined,
);
const [first, last] = [all[0], all.at(-1)];
assert.ok(first !== undefined && last !== undefined);
assert.equal(first.versions.updates, true);
assert.notEqual(first.versions.running, newest);
assert.equal(last.versions.running, newest);
// The one published may be from before it said how an update went: the old one has said so then.
const went = all.find((r) => r.update !== undefined)?.update;
if (went !== undefined)
  assert.deepEqual([went.from, went.to], [first.versions.running, newest]);
console.log(`it went from ${first.versions.running} to ${newest}, and runs`);

// The published one, as it was just installed, and the one built here installed over it.
// Windows holds a program's folder for a moment after the program ends.
for (let tries = 0; existsSync(OWN); tries++) {
  try {
    renameSync(OWN, join(work, "joined-before"));
  } catch (e) {
    if (tries === 60) throw e;
    await new Promise((r) => setTimeout(r, 500));
  }
}
const over = await told(
  exe,
  (r) => r.versions.running === first.versions.running,
  {
    then: () => {
      console.log("installing over it");
      put(exe);
    },
  },
);
assert.equal(over[0]?.versions.running, newest);
console.log(
  `installed over ${newest}, ${first.versions.running} runs where it ran`,
);
process.exit(0);
