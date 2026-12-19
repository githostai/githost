// The walk for a clone whose tail streams: the same repository on main's code and on the branch's. A
// clone of it needs a cover and a tail of 96 MiB. On the branch, the engine is killed partway through
// the tail, then frozen partway through another; after each, git must say the clone failed, leave no
// folder, and a second clone must be whole.
//   node walk-tail.ts <main's checkout> <the branch's checkout>
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";

const [OLD = "", NEW = ""] = process.argv.slice(2);
const { claimFirstAdminSession, claimIdp } = await import(join(NEW, "tests/signin/claim.ts"));
const { servePort } = await import(join(NEW, "tests/port.ts"));
const tmp = mkdtempSync(join(process.env.TMPDIR ?? "", "walk-tail-"));
const t0 = Date.now();
const say = (s: string): void => console.log(`+${((Date.now() - t0) / 1000).toFixed(1)}s ${s}`);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const env = {
  ...process.env, HOME: tmp, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "walk", GIT_AUTHOR_EMAIL: "walk@example.invalid",
  GIT_COMMITTER_NAME: "walk", GIT_COMMITTER_EMAIL: "walk@example.invalid",
};
const git = (cwd: string, a: string[]): string =>
  execFileSync("git", a, { cwd, env, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] }).trim();

/** What to do once, when a fetch's answer has passed `after` bytes; the answer waits for it. */
let partway: { after: number; act: () => Promise<void> } | undefined;
let firstPack = 0;
let carried = 0;

async function side(root: string, what: string, breaks: boolean): Promise<boolean> {
  const CODE = randomBytes(32).toString("base64url");
  const port = await servePort("");
  const base = `http://127.0.0.1:${String(port)}`;
  const idp = await claimIdp(base, ["ada"]);
  const lines: string[] = [];
  const out: string[] = [];
  const p = spawn(process.execPath, ["scripts/serve-system.ts"], {
    cwd: root,
    env: { ...process.env, PORT: String(port), ADMIN_CLAIM: CODE, GITHOST_STATE_DIR: join(tmp, what), ...idp.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const ended = new Promise<void>((r) => p.on("exit", () => r()));
  createInterface({ input: p.stderr }).on("line", (l) => {
    lines.push(l);
    if (/concat|\btail\b|cover|fetch ada/.test(l)) say(`${what} log: ${l.slice(0, 260)}`);
  });
  const up = await new Promise<boolean>((r) => {
    createInterface({ input: p.stdout }).on("line", (l) => { out.push(l); lines.push(l); if (/concat|\btail\b/.test(l)) say(`${what} log: ${l.slice(0, 260)}`); if (l.includes("ready")) r(true); });
    p.on("exit", () => r(false));
  });
  if (!up) throw new Error(`${what} exited before ready:\n${lines.slice(-40).join("\n")}`);
  say(`${what} is up`);
  // In front of it, so an answer can be held partway.
  const front = createServer((q, a) => {
    const u = request(base + (q.url ?? "/"), { method: q.method, headers: { ...q.headers, host: `127.0.0.1:${String(port)}` } }, (r: IncomingMessage) => {
      a.writeHead(r.statusCode ?? 502, r.headers);
      const pack = (q.url ?? "").endsWith("/git-upload-pack");
      let n = 0;
      r.on("data", (c: Buffer) => {
        n += c.byteLength;
        if (pack && n > 100_000 && firstPack === 0) firstPack = Date.now();
        if (pack) carried = Math.max(carried, n);
        if (!a.write(c)) { r.pause(); a.once("drain", () => { if (!holding) r.resume(); }); }
        if (pack && partway !== undefined && n > partway.after) {
          const { act } = partway;
          partway = undefined;
          holding = true;
          r.pause();
          void act().finally(() => { holding = false; r.resume(); });
        }
      });
      let holding = false;
      r.on("end", () => a.end());
      r.on("aborted", () => a.destroy());
      r.on("error", () => a.destroy());
    });
    u.on("error", () => a.destroy());
    q.pipe(u);
  });
  await new Promise<void>((r) => front.listen(0, "127.0.0.1", r));
  const address = front.address();
  const open = `http://127.0.0.1:${String(typeof address === "object" ? address?.port : 0)}/ada/open.git`;
  let ok = true;
  const must = (good: boolean, s: string): void => { say(`${good ? "ok" : "WRONG"}: ${s}`); if (!good) ok = false; };
  try {
    const ada: string = (await claimFirstAdminSession(base, CODE, "ada")).token;
    const made = await fetch(base + "/api/v3/user/repos", { method: "POST", headers: { Authorization: "Bearer " + ada, "Content-Type": "application/json" }, body: JSON.stringify({ name: "open", private: false }) });
    if (!made.ok) throw new Error(`create: ${String(made.status)} ${await made.text()}`);
    const work = join(tmp, `${what}-work`);
    git(tmp, ["init", "-q", "-b", "main", work]);
    git(work, ["remote", "add", "origin", `${base}/ada/open.git`.replace("://", `://x:${ada}@`)]);
    const commit = (f: string, body: string | Buffer, m = "Change " + f): void => {
      writeFileSync(join(work, f), body);
      git(work, ["add", f]);
      git(work, ["commit", "-qm", m]);
    };
    const push = (): void => void git(work, ["push", "-q", "origin", "main"]);
    /**
     * A push, then one the repository half refuses: `turn` lands, and deleting main (the default
     * branch) is refused before the engine has the push. That pack is marked as maybe holding what a
     * refused ref brought (git-receive's UNKNOWN_TIP), and plan.ts never hands such a pack out whole:
     * a clone is served from the cover, with a tail for the packs since. (A pack holding an object an
     * earlier one holds would do it too, but a small merge clears that within seconds; the mark stays
     * until a rewrite.)
     */
    const again = (n: string): void => {
      commit("turn.txt", `turn ${n}\n`); push();
      const has = git(work, ["branch", "--list", "turn"]) !== "";
      git(work, ["checkout", "-q", ...(has ? [] : ["-b"]), "turn"]);
      commit("aside.txt", `aside ${n}\n`);
      const half = spawnSync("git", ["push", "origin", "turn:refs/heads/turn", ":refs/heads/main"], { cwd: work, env, encoding: "utf8" });
      git(work, ["checkout", "-q", "main"]);
      if (half.status === 0 || git(work, ["ls-remote", "origin", "refs/heads/turn"]).split("\t")[0] !== git(work, ["rev-parse", "turn"]))
        throw new Error(`the half-refused push: ${half.stderr.trim().split("\n").join(" | ")}`);
    };
    type Got = { ok: boolean; ms: number; first: number; err: string; dir: string };
    const clone = (name: string): Promise<Got> => {
      const dir = join(tmp, `${what}-${name}`);
      const from = Date.now();
      firstPack = 0;
      carried = 0;
      return new Promise((r) => {
        const c = spawn("git", ["clone", "--no-progress", open, dir], { cwd: tmp, env, stdio: ["ignore", "ignore", "pipe"] });
        let err = "";
        c.stderr.on("data", (d: Buffer) => (err += d.toString()));
        c.on("close", (code) => r({ ok: code === 0, ms: Date.now() - from, first: firstPack === 0 ? 0 : firstPack - from, err, dir }));
      });
    };
    const whole = (g: Got): boolean => {
      if (!g.ok) return false;
      git(g.dir, ["fsck", "--strict", "--full"]);
      const same = git(g.dir, ["rev-parse", "HEAD"]) === git(work, ["rev-parse", "HEAD"]) && git(g.dir, ["rev-list", "--objects", "--all"]).split("\n").length === git(work, ["rev-list", "--objects", "--branches"]).split("\n").length;
      rmSync(g.dir, { recursive: true, force: true });
      return same;
    };
    const told = (g: Got): string => `${g.ok ? "cloned" : "failed"} in ${String(g.ms)} ms, pack's first bytes at ${String(g.first)} ms, ${String(carried)} bytes${g.ok ? "" : `; git said: ${g.err.trim().split("\n").join(" | ").slice(0, 500)}`}`;

    commit("turn.txt", "the first words\n"); push();
    commit("base.bin", randomBytes(5_000_000)); push();
    again("one");
    // Clones until a base and a rest beyond it serve.
    const served = (from: number, re: RegExp): boolean => lines.slice(from).some((l) => re.test(l));
    let ready = false;
    for (let i = 0; i < 12 && !ready; i++) {
      const g = await clone(`warm${String(i)}`);
      must(whole(g), `clone ${String(i + 1)} while covers are built: ${told(g)}`);
      again(`warm ${String(i)}`);
      await sleep(4000);
      const from = lines.length;
      const h = await clone(`try${String(i)}`);
      must(whole(h), `  and after another push: ${told(h)}`);
      await sleep(1000);
      ready = served(from, /a tail (of \d+ objects|beyond it)/);
    }
    if (!ready) throw new Error("no clone was given a cover and a tail");
    // Two pushes: a host takes at most 100 MB in one.
    for (let i = 0; i < 12; i++) {
      commit(`big${String(i)}.bin`, randomBytes(8 << 20));
      if (i % 6 === 5) push();
    }
    again("after the big push");
    let from = lines.length;
    const big = await clone("big");
    must(whole(big), `a clone with 96 MiB past its cover: ${told(big)}`);
    await sleep(1000);
    say(`  tail streamed: ${String(served(from, /concat .*a tail of/))}; built by the engine instead: ${String(served(from, /the engine builds the clone/))}`);
    if (!breaks) return ok;
    must(served(from, /concat .*a tail of/) && !served(from, /the engine builds the clone/), "the tail streamed");

    for (const how of ["killed", "frozen"] as const) {
      let thaw = (): void => undefined;
      from = lines.length;
      partway = {
        after: 8 << 20,
        act: async () => {
          if (how === "killed") {
            const at = out.length;
            p.kill("SIGUSR2");
            while (!out.slice(at).some((l) => l.includes("engine restarted cold"))) await sleep(50);
          } else {
            const pids = execFileSync("pgrep", ["-x", "githost-engine"], { encoding: "utf8" }).trim().split("\n").map(Number);
            for (const pid of pids) process.kill(pid, "SIGSTOP");
            thaw = () => { for (const pid of pids) process.kill(pid, "SIGCONT"); };
          }
          say(`engine ${how}, ${String(carried)} bytes into the answer`);
        },
      };
      const cut = await clone(how);
      thaw();
      must(partway === undefined, `the engine was ${how} partway`);
      partway = undefined;
      must(!cut.ok && cut.err.trim() !== "", `the clone: ${told(cut)}`);
      must(!existsSync(cut.dir), "no half a clone left behind");
      await sleep(1000);
      must(served(from, /concat .*a tail of.*failed \(/), "the failure is logged, with the repository and why");
      from = lines.length;
      const next = await clone(`${how}-again`);
      must(whole(next), `the same clone again: ${told(next)}, fsck clean, every object there`);
      await sleep(1000);
      say(`  tail streamed: ${String(served(from, /concat .*a tail of/))}; built by the engine instead: ${String(served(from, /the engine builds the clone/))}`);
    }
    return ok;
  } finally {
    front.closeAllConnections();
    front.close();
    if (p.exitCode === null) p.kill("SIGTERM");
    await ended;
    await idp.close();
  }
}

let code = 1;
try {
  const a = await side(OLD, "main", false);
  const b = await side(NEW, "branch", true);
  code = a && b ? 0 : 1;
  say(code === 0 ? "PASSED" : "FAILED: see WRONG above");
} catch (e) {
  say("FAILED: " + String(e));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(code);
