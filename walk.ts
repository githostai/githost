// The walk for step 2b, as a deploy meets it: a githost on main's code takes a repository with many
// branches, a pull request, a forced push and a deletion; it stops, and 2b's code starts on the same
// data. Then push, force a secret away, delete a branch, watch reclaim as an administrator, clone as a
// stranger, and read the repository's own database for the roots log.
//   node walk2b.ts <main's checkout> <2b's checkout>
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

const [OLD = "", NEW = ""] = process.argv.slice(2);
const BRANCHES = 2500;
const { claimFirstAdminSession, claimIdp } = await import(join(NEW, "tests/signin/claim.ts"));
const { servePort } = await import(join(NEW, "tests/port.ts"));
const tmp = mkdtempSync(join(process.env.TMPDIR ?? "", "walk2b-"));
const state = join(tmp, "state");
const CODE = randomBytes(32).toString("base64url");
const t0 = Date.now();
const say = (s: string): void => console.log(`+${((Date.now() - t0) / 1000).toFixed(1)}s ${s}`);
const port = await servePort("");
const base = `http://127.0.0.1:${String(port)}`;
const idp = await claimIdp(base, ["ada"]);

type Served = { stop: () => Promise<void> };
async function start(root: string, what: string): Promise<Served> {
  const p = spawn(process.execPath, ["scripts/serve-system.ts"], {
    cwd: root,
    env: { ...process.env, PORT: String(port), ADMIN_CLAIM: CODE, GITHOST_STATE_DIR: state, ...idp.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const ended = new Promise<void>((r) => p.on("exit", () => r()));
  let tail = "";
  createInterface({ input: p.stderr }).on("line", (l) => {
    tail = (tail + l + "\n").slice(-3000);
    if (l.includes("packs: ")) lines.push(l);
    if (/packs: |migrat|SQLITE|constraint/i.test(l) && !/delivered/.test(l)) say(`${what} log: ${l.slice(0, 240)}`);
  });
  const up = await new Promise<boolean>((r) => {
    createInterface({ input: p.stdout }).on("line", (l) => { if (l.includes("ready")) r(true); });
    p.on("exit", () => r(false));
  });
  if (!up) throw new Error(`${what} exited before ready:\n${tail}`);
  say(`${what} is up`);
  return { stop: async () => { if (p.exitCode === null) p.kill("SIGTERM"); await ended; say(`${what} stopped`); } };
}

const env = {
  ...process.env, HOME: tmp, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "walk", GIT_AUTHOR_EMAIL: "walk@example.invalid",
  GIT_COMMITTER_NAME: "walk", GIT_COMMITTER_EMAIL: "walk@example.invalid",
};
const git = (cwd: string, a: string[], input?: string): string =>
  execFileSync("git", a, { cwd, env, encoding: "utf8", maxBuffer: 1 << 28, ...(input === undefined ? {} : { input }), stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] }).trim();
const holds = (dir: string, sha: string): boolean => {
  try { git(dir, ["cat-file", "-e", sha]); return true; } catch { return false; }
};

/** The roots log's tables in the repository's own database, read while nothing serves it. */
function roots(): void {
  for (const f of readdirSync(state, { recursive: true, encoding: "utf8" })) {
    if (!f.endsWith(".sqlite")) continue;
    const db = new DatabaseSync(join(state, f), { readOnly: true });
    try {
      const n = (t: string): number => Number((db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n);
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'kept_tips'").get() === undefined) continue;
      const has = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'pack_roots'").get() !== undefined;
      say(`database: ${String(n("refs"))} refs, ${String(n("kept_tips"))} kept tips, ` + (has
        ? `${String(n("pack_roots"))} roots kept, ${String(n("pack_roots_changed"))} changes not folded yet, list in force: ${JSON.stringify(db.prepare("SELECT count, visible, key IS NOT NULL AS stored FROM pack_roots_base").get() ?? null)}`
        : "no roots log yet"));
    } finally { db.close(); }
  }
}

const lines: string[] = [];
let code = 1;
let served: Served | undefined;
try {
  served = await start(OLD, "main");
  const ada: string = (await claimFirstAdminSession(base, CODE, "ada")).token;
  const api = async (method: string, path: string, body?: unknown): Promise<any> => {
    const r = await fetch(base + path, {
      method,
      headers: { Authorization: "Bearer " + ada, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const t = await r.text();
    if (!r.ok) throw new Error(`${method} ${path}: ${String(r.status)} ${t.slice(0, 400)}`);
    return t === "" ? null : JSON.parse(t);
  };
  await api("POST", "/api/v3/user/repos", { name: "open", private: false });
  const open = base + "/ada/open.git";
  const work = join(tmp, "work");
  git(tmp, ["init", "-q", "-b", "main", work]);
  git(work, ["remote", "add", "origin", open.replace("://", `://x:${ada}@`)]);
  const commit = (f: string, text: string): string => {
    writeFileSync(join(work, f), text);
    git(work, ["add", f]);
    git(work, ["commit", "-qm", "Add " + f]);
    return git(work, ["rev-parse", "HEAD"]);
  };
  const first = commit("README.md", "# open\n");
  git(work, ["push", "-q", "origin", "main"]);
  // A commit of its own for each branch.
  let stream = "";
  for (let i = 0; i < BRANCHES; i++)
    stream += `commit refs/heads/b${String(i)}\ncommitter walk <walk@example.invalid> ${String(1760000000 + i)} +0000\ndata 3\nb${String(i % 10)}\nfrom ${first}\nM 100644 inline f${String(i)}\ndata ${String(String(i).length)}\n${String(i)}\n`;
  git(work, ["fast-import", "--quiet"], stream);
  for (let i = 0; i < BRANCHES; i += 500)
    git(work, ["push", "-q", "origin", ...Array.from({ length: Math.min(500, BRANCHES - i) }, (_, k) => `refs/heads/b${String(i + k)}`)]);
  const pull = await api("POST", "/api/v3/repos/ada/open/pulls", { title: "One", head: "b1", base: "main" });
  const early = commit("early-secret.txt", "early\n");
  git(work, ["push", "-q", "origin", "main"]);
  git(work, ["reset", "-q", "--hard", first]);
  commit("second.txt", "second\n");
  git(work, ["push", "-q", "-f", "origin", "main"]);
  git(work, ["push", "-q", "origin", ":refs/heads/b2"]);
  say(`on main: ${String(BRANCHES)} branches, pull request #${String(pull.number)}, one commit forced away, one branch deleted`);
  await served.stop();
  served = undefined;
  roots();

  served = await start(NEW, "2b");
  const refsNow = (): string[] => git(tmp, ["ls-remote", "--heads", open]).split("\n");
  say(`same data, 2b's code: ${String(refsNow().length)} branches listed, pull request is ${(await api("GET", `/api/v3/repos/ada/open/pulls/${String(pull.number)}`)).state}`);
  const good = git(work, ["rev-parse", "HEAD"]);
  const secret = commit("password.txt", "hunter2\n");
  let t = Date.now();
  git(work, ["push", "-q", "origin", "main"]);
  say(`first push after the upgrade: ${String(Date.now() - t)} ms`);
  git(work, ["reset", "-q", "--hard", good]);
  const clean = commit("clean.txt", "clean\n");
  git(work, ["push", "-q", "-f", "origin", "main"]);
  git(work, ["push", "-q", "origin", ":refs/heads/b3"]);
  const from = Date.now();
  say("pushed a secret, forced it away, deleted b3");
  let last = "";
  for (;;) {
    const s = await api("GET", "/api/admin/repos/ada%2Fopen/reclaim");
    const seen = JSON.stringify({ job: s.job?.kind ?? s.job, due_at: s.due_at, error: s.error, packs: s.packs.map((p: any) => ({ hidden: p.hidden, marked: p.marked })) });
    if (seen !== last) say("reclaim: " + (last = seen));
    if (s.job === null && s.packs.some((p: any) => p.hidden) && s.packs.every((p: any) => !p.marked)) break;
    if (Date.now() - from > 900_000) throw new Error("not split fifteen minutes on");
    await new Promise((r) => setTimeout(r, 1000));
  }
  say(`split ${((Date.now() - from) / 1000).toFixed(0)} s after the last push`);
  const times: number[] = [];
  for (let i = 0; i < 10; i++) {
    commit(`later${String(i)}.txt`, "later\n");
    t = Date.now();
    git(work, ["push", "-q", "origin", "main"]);
    times.push(Date.now() - t);
  }
  say(`ten more pushes: ${times.join(", ")} ms`);
  const clone = join(tmp, "clone");
  git(tmp, ["clone", "-q", open, clone]);
  git(clone, ["fsck", "--strict"]);
  const heads = refsNow().length;
  const ok = !holds(clone, secret) && !holds(clone, early) && holds(clone, clean) && heads === BRANCHES - 2 + 1;
  say(`a stranger's clone: fsck clean; holds the secret: ${String(holds(clone, secret))}; the one forced away before the upgrade: ${String(holds(clone, early))}; the clean commit: ${String(holds(clone, clean))}; ${String(heads)} branches`);
  // The list goes wrong on purpose: a branch's commit leaves it, with nothing in the log. A big file,
  // so its pack is worth rewriting.
  writeFileSync(join(work, "big.bin"), randomBytes(3_000_000));
  git(work, ["checkout", "-q", "-b", "topic", clean]);
  git(work, ["add", "big.bin"]);
  git(work, ["commit", "-qm", "A branch to lose"]);
  const topic = git(work, ["rev-parse", "HEAD"]);
  git(work, ["push", "-q", "origin", "topic"]);
  git(work, ["checkout", "-q", "main"]);
  const bump = (what: string): void => {
    const at = git(work, ["rev-parse", "HEAD"]);
    commit(`${what}.txt`, what);
    git(work, ["push", "-q", "origin", "main"]);
    git(work, ["reset", "-q", "--hard", at]);
    commit(`${what}-after.txt`, what);
    git(work, ["push", "-q", "-f", "origin", "main"]);
  };
  const until = async (what: string, ms: number, done: () => boolean | Promise<boolean>, each?: () => void): Promise<void> => {
    const since = Date.now();
    while (!(await done())) {
      if (Date.now() - since > ms) throw new Error(`no ${what} after ${String(ms / 1000)} s`);
      each?.();
      await new Promise((r) => setTimeout(r, 2000));
    }
    say(`${what}: ${((Date.now() - since) / 1000).toFixed(0)} s`);
  };
  bump("folds-topic-in");
  const reclaim = (): Promise<any> => api("GET", "/api/admin/repos/ada%2Fopen/reclaim");
  const asked = new Date().toISOString();
  await until("a scan that knows topic", 900_000, async () => {
    const s = await reclaim();
    return s.job === null && s.error === null && s.scanned_at !== null && s.scanned_at > asked && s.packs.some((p: any) => p.hidden);
  });
  await served.stop();
  served = undefined;
  let gone = 0;
  for (const f of readdirSync(state, { recursive: true, encoding: "utf8" })) {
    if (!f.endsWith(".sqlite")) continue;
    const db = new DatabaseSync(join(state, f));
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'pack_roots'").get() === undefined) continue;
      gone += Number(db.prepare("DELETE FROM pack_roots WHERE oid = ?").run(topic).changes);
      db.prepare("UPDATE pack_roots_base SET key = NULL").run();
    } finally { db.close(); }
  }
  say(`taken off the list by hand: ${String(gone)} root`);
  const mark = lines.length;
  served = await start(NEW, "2b");
  bump("wakes-clean-up");
  let reads = 0;
  const readTopic = (): void => {
    const d = join(tmp, "topic");
    git(tmp, ["clone", "-q", "--depth", "1", "--single-branch", "-b", "topic", open, d]);
    if (git(d, ["rev-parse", "HEAD"]) !== topic) throw new Error("topic is somewhere else");
    rmSync(d, { recursive: true, force: true });
    reads++;
  };
  const wrong = (): boolean => lines.slice(mark).some((l) => l.includes("list of roots was wrong before"));
  await until("the check before the swap found it", 1_500_000, wrong, readTopic);
  say("log: " + (lines.slice(mark).find((l) => l.includes("list of roots was wrong before")) ?? ""));
  const pick = /before a rewrite of (\S+) \(/.exec(lines.slice(mark).find((l) => l.includes("list of roots was wrong before")) ?? "")?.[1] ?? "";
  const listed = async (): Promise<string[]> => (await reclaim()).packs.map((p: any) => p.key);
  const stayed = (await listed()).includes(pick);
  say(`the old pack is still the one listed: ${String(stayed)}`);
  await until("the rewrite ran again and replaced it", 1_500_000, async () => !(await listed()).includes(pick), readTopic);
  readTopic();
  const again = join(tmp, "again");
  git(tmp, ["clone", "-q", open, again]);
  git(again, ["fsck", "--strict"]);
  const kept = gone === 1 && stayed && pick !== "" && holds(again, topic);
  say(`topic read ${String(reads)} times, never failing; a full clone holds it: ${String(holds(again, topic))}, fsck clean`);
  await served.stop();
  served = undefined;
  roots();
  code = ok && kept ? 0 : 1;
  say(ok && kept ? "PASSED" : "FAILED: see the line above");
} catch (e) {
  say("FAILED: " + String(e));
} finally {
  await served?.stop();
  await idp.close();
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(code);
