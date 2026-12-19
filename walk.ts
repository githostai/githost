// The roots log's walk on githost's own history, judged without the root queries or the list: a
// githost on the live code takes githost's main, with branches and tags at its commits and pull
// requests of commits of their own (open, and closed with their branches deleted), deletes and
// force-pushes some branches, and scans. Then the roots log's code starts on the same data: the update's guard records the first
// replacement and waits; its day is skipped in the stopped server's database; clean-up runs until
// it settles. Afterwards every branch and tag `git ls-remote` showed and every pull request's head
// is still there, a mirror clone passes fsck, and each opens through the API. A kept pack is put
// back and clean-up restarted. Covers are watched for a minute at the end.
//   node walk3.ts <the live code's checkout> <the roots log's checkout> <a clone of githost with main's history>
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

const [OLD = "", NEW = "", SOURCE = ""] = process.argv.slice(2);
const { claimFirstAdminSession, claimIdp } = await import(join(NEW, "tests/signin/claim.ts"));
const { servePort } = await import(join(NEW, "tests/port.ts"));
const tmp = mkdtempSync(join(process.env.TMPDIR ?? "", "walk3-"));
const state = join(tmp, "state");
const CODE = randomBytes(32).toString("base64url");
const t0 = Date.now();
const say = (s: string): void => console.log(`+${((Date.now() - t0) / 1000).toFixed(1)}s ${s}`);
const port = await servePort("");
const base = `http://127.0.0.1:${String(port)}`;
const idp = await claimIdp(base, ["ada"]);
const lines: { at: number; l: string }[] = [];

type Served = { stop: () => Promise<void> };
async function start(root: string, what: string): Promise<Served> {
  const p = spawn(process.execPath, ["scripts/serve-system.ts"], {
    cwd: root,
    env: { ...process.env, PORT: String(port), ADMIN_CLAIM: CODE, GITHOST_STATE_DIR: state, ...idp.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const ended = new Promise<void>((r) => p.on("exit", () => r()));
  let tail = "";
  const each = (l: string): void => {
    tail = (tail + l + "\n").slice(-3000);
    if (l.includes("packs: ")) lines.push({ at: Date.now(), l });
    if (/packs: .*(held|wrong|refused|waits|settled|ready|swap)|guard|migrat|SQLITE|constraint/i.test(l) && !/delivered/.test(l)) say(`${what} log: ${l.slice(0, 260)}`);
  };
  // Both streams: console.info goes to stdout, and an undrained pipe would stall the server.
  createInterface({ input: p.stdout }).on("line", each);
  createInterface({ input: p.stderr }).on("line", each);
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
  execFileSync("git", a, { cwd, env, encoding: "utf8", maxBuffer: 1 << 30, ...(input === undefined ? {} : { input }), stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] }).trim();
const holds = (dir: string, sha: string): boolean => {
  try { git(dir, ["cat-file", "-e", sha + "^{commit}"]); return true; } catch { return false; }
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Each repository database with packs, opened writable while nothing serves it. */
function eachRepoDb(fn: (db: DatabaseSync) => void): void {
  for (const f of readdirSync(state, { recursive: true, encoding: "utf8" })) {
    if (!f.endsWith(".sqlite")) continue;
    const db = new DatabaseSync(join(state, f));
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'pack_guard_state'").get() === undefined) continue;
      fn(db);
    } finally { db.close(); }
  }
}

let served: Served | undefined;
let code = 1;
try {
  served = await start(OLD, "main");
  const ada: string = (await claimFirstAdminSession(base, CODE, "ada")).token;
  const api = async (method: string, path: string, body?: unknown, ok = true): Promise<any> => {
    // A burst of pull requests meets githost's own rate limit: wait as it says, and ask again.
    let r: Response;
    let t: string;
    for (let tries = 0; ; tries++) {
      r = await fetch(base + path, {
        method,
        headers: { Authorization: "Bearer " + ada, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      t = await r.text();
      if (r.status !== 429 || tries === 20) break;
      const wait = Number(r.headers.get("retry-after") ?? "");
      await sleep(Number.isFinite(wait) && wait > 0 ? Math.min(wait, 120) * 1000 : 15_000);
    }
    if (ok && !r.ok) throw new Error(`${method} ${path}: ${String(r.status)} ${t.slice(0, 400)}`);
    return ok ? (t === "" ? null : JSON.parse(t)) : { status: r.status, text: t };
  };
  const reclaim = (): Promise<any> => api("GET", "/api/admin/repos/ada%2Fgithost/reclaim");
  await api("POST", "/api/v3/user/repos", { name: "githost", private: false });
  const remote = base + "/ada/githost.git";
  const push = remote.replace("://", `://x:${ada}@`);

  // githost's own history, refs made of it: a branch at every 20th commit of main's first parents
  // (1,500 at most), a tag at every 200th, and 120 pull request branches, each a commit of its own
  // on one of those. Copies of githost.ai's data stay off this machine, so the refs are made here.
  const src = join(tmp, "src");
  git(tmp, ["clone", "-q", "--no-checkout", SOURCE, src]);
  // A clone takes the source's branches only, and a CI checkout has main as origin/main alone.
  git(src, ["fetch", "-q", SOURCE, "+refs/remotes/origin/main:refs/remotes/origin/main"]);
  const line = git(src, ["rev-list", "--first-parent", "origin/main"]).split("\n").reverse();
  const at = line.filter((_, i) => i % 20 === 0).slice(-1500);
  const marks = line.filter((_, i) => i % 200 === 0);
  let stream = "";
  at.forEach((c, i) => { stream += `reset refs/heads/h/${String(i)}\nfrom ${c}\n\n`; });
  marks.forEach((c, i) => { stream += `reset refs/tags/t/${String(i)}\nfrom ${c}\n\n`; });
  const PRS = 120;
  for (let i = 0; i < PRS; i++) {
    const from = at[Math.floor((i * at.length) / PRS)]!;
    const body = `pull ${String(i)}\n`;
    stream += `commit refs/heads/pr/${String(i)}\ncommitter walk <walk@example.invalid> ${String(1760000000 + i)} +0000\ndata ${String(body.length)}\n${body}from ${from}\nM 100644 inline walk/pull-${String(i)}.txt\ndata ${String(body.length)}\n${body}\n`;
  }
  git(src, ["fast-import", "--quiet"], stream);
  let t = Date.now();
  // A host takes at most 100 MB in one push: main goes up along its first parents in steps, a step
  // halved when the host refuses it.
  for (let done = -1, step = 100; done < line.length - 1; ) {
    const to = Math.min(done + step, line.length - 1);
    try {
      git(src, ["push", "-q", push, `${line[to]!}:refs/heads/main`]);
      done = to;
    } catch (e) {
      if (step === 1) throw e;
      step = Math.max(1, Math.floor(step / 2));
    }
  }
  const branches = git(src, ["for-each-ref", "--format=%(refname)", "refs/heads/h/", "refs/heads/pr/"]).split("\n").filter((r) => r !== "");
  const tagRefs = git(src, ["for-each-ref", "--format=%(refname)", "refs/tags/"]).split("\n").filter((r) => r !== "");
  const specs = [...branches, ...tagRefs].map((r) => `${r}:${r}`);
  for (let i = 0; i < specs.length; i += 200) git(src, ["push", "-q", "-f", push, ...specs.slice(i, i + 200)]);
  const heads = branches.filter((r) => r.startsWith("refs/heads/h/")).map((r) => r.slice("refs/heads/".length));
  say(`pushed main (${String(line.length)} first-parent commits), ${String(heads.length)} branches, ${String(tagRefs.length)} tags and ${String(PRS)} pull request branches in ${String(Date.now() - t)} ms`);

  // A pull request for each pr/ branch; every other one closed, its branch deleted.
  const opened: number[] = [];
  let refused = 0;
  for (let i = 0; i < PRS; i++) {
    const r = await api("POST", "/api/v3/repos/ada/githost/pulls", { title: `Pull ${String(i)}`, head: `pr/${String(i)}`, base: "main" }, false);
    if (r.status === 201) opened.push(JSON.parse(r.text).number); else { refused++; if (refused <= 3) say(`pull refused: ${String(r.status)} ${r.text.slice(0, 200)}`); }
  }
  const closed: number[] = [];
  const work = src;
  git(work, ["remote", "set-url", "origin", push]);
  for (let i = 0; i < opened.length; i += 2) {
    const number = opened[i]!;
    const pr = await api("PATCH", `/api/v3/repos/ada/githost/pulls/${String(number)}`, { state: "closed" });
    closed.push(number);
    git(work, ["push", "-q", "origin", `:refs/heads/${pr.head.ref}`]);
  }
  say(`pull requests: ${String(opened.length)} opened (${String(refused)} refused), ${String(closed.length)} closed with their branches deleted`);

  // Garbage for clean-up: a fifth of the other branches deleted, a few forced back a commit.
  const others = heads.filter((b) => b !== "main");
  const deleted = others.filter((_, i) => i % 5 === 0);
  for (let i = 0; i < deleted.length; i += 200)
    git(work, ["push", "-q", "origin", ...deleted.slice(i, i + 200).map((b) => `:refs/heads/${b}`)]);
  let forced = 0;
  for (const b of others.filter((_, i) => i % 5 === 1).slice(0, 20)) {
    try { git(work, ["push", "-q", "-f", "origin", `${git(work, ["rev-parse", `refs/heads/${b}`])}~1:refs/heads/${b}`]); forced++; } catch { /* a root commit */ }
  }
  // Garbage past reclaim's threshold (64 MiB): branches of random data, deleted. Their tips are kept,
  // so main's code scans them live; the roots log's code expires the kept tips, and must rewrite.
  const mainTip = line[line.length - 1]!;
  const JUNK = 16;
  for (let b = 0; b < JUNK; b += 4) {
    let junk = "";
    for (let i = b; i < b + 4; i++) {
      const data = randomBytes(6 << 20).toString("base64");
      junk += `commit refs/heads/junk/${String(i)}\ncommitter walk <walk@example.invalid> ${String(1770000000 + i)} +0000\ndata 5\njunk\nfrom ${mainTip}\nM 100644 inline junk.bin\ndata ${String(data.length)}\n${data}\n`;
    }
    git(work, ["fast-import", "--quiet", "--force"], junk);
    git(work, ["push", "-q", "-f", "origin", ...Array.from({ length: 4 }, (_, k) => `refs/heads/junk/${String(b + k)}:refs/heads/junk/${String(b + k)}`)]);
  }
  git(work, ["push", "-q", "origin", ...Array.from({ length: JUNK }, (_, i) => `:refs/heads/junk/${String(i)}`)]);
  say(`on main's code: ${String(deleted.length)} branches deleted, ${String(forced)} forced back a commit, ${String(JUNK)} branches of 8 MiB of random text pushed and deleted`);
  await api("POST", "/api/admin/repos/ada%2Fgithost/reclaim");
  const since = new Date().toISOString();
  for (;;) {
    const s = await reclaim();
    if (s.job === null && s.scanned_at !== null && s.scanned_at > since) { say(`main's scan: ${String(s.packs_total)} packs, ${String(s.bytes_total)} bytes, live ${String(s.live_total)}; ${s.why}`); break; }
    if (Date.now() - t0 > 3_600_000) throw new Error("main never scanned");
    await sleep(3000);
  }

  // What must still be there afterwards: what ls-remote shows now, and every pull request's head.
  const listed = new Map<string, string>();
  for (const l of git(tmp, ["ls-remote", remote]).split("\n")) {
    const [sha, ref] = l.split("\t");
    if (sha !== undefined && ref !== undefined && (ref.startsWith("refs/heads/") || ref.startsWith("refs/tags/") || ref.startsWith("refs/pull/"))) listed.set(ref, sha);
  }
  const pullHeads = new Map<number, string>();
  for (let page = 1; ; page++) {
    const got: any[] = await api("GET", `/api/v3/repos/ada/githost/pulls?state=all&per_page=100&page=${String(page)}`);
    for (const p of got) pullHeads.set(p.number, p.head.sha);
    if (got.length < 100) break;
  }
  say(`to keep: ${String(listed.size)} refs ls-remote shows, ${String(pullHeads.size)} pull request heads (${String(closed.length)} closed)`);
  await served.stop();
  served = undefined;
  // The kept tips past their restore window, as if it had gone by: the expiry runs on its own
  // schedule, as it would for anyone. An administrator's expiry asks for a removal, which the
  // update's guard steps aside for, so it wouldn't test the guard at all.
  for (const f of readdirSync(state, { recursive: true, encoding: "utf8" })) {
    if (!f.endsWith(".sqlite")) continue;
    const db = new DatabaseSync(join(state, f));
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'kept_tips'").get() === undefined) continue;
      db.prepare("UPDATE kept_tips SET at = at - 400 * 86400000").run();
      db.prepare("UPDATE kept_expiry SET due = 0").run();
      db.prepare("UPDATE actor_queue SET scheduled = 0 WHERE type = 'refs/expire-kept'").run();
    } finally { db.close(); }
  }
  say("kept tips aged past their window in the stopped server's database");

  served = await start(NEW, "roots log");
  const g0 = (await reclaim()).guard;
  say(`the update's guard: ${JSON.stringify(g0)}`);
  if (g0 === null) throw new Error("no guard on a repository that had packs");
  // After the update: one more branch deleted, and a push to main between the list and the job.
  const lateDeleted = others.filter((_, i) => i % 5 === 2).slice(0, 5);
  git(work, ["push", "-q", "origin", ...lateDeleted.map((b) => `:refs/heads/${b}`)]);
  for (const b of lateDeleted) listed.delete(`refs/heads/${b}`);
  // The push wakes the queue, and the expiry, due, runs: the junk's data is unreachable now.
  await sleep(15_000);
  await api("POST", "/api/admin/repos/ada%2Fgithost/reclaim");
  t = Date.now();
  let last = "";
  let first: any = null;
  for (;;) {
    const s = await reclaim();
    const seen = JSON.stringify({ job: s.job, why: s.why, first: s.guard?.first ?? null, held: s.guard?.held ?? [] });
    if (seen !== last) say("reclaim: " + (last = seen).slice(0, 600));
    if (s.guard?.first !== null && s.job === null) { first = s.guard.first; break; }
    if (s.guard?.held.length > 0 && s.job === null && /under threshold|nothing/.test(s.why)) break;
    if (s.job === null && /under threshold/.test(s.why) && Date.now() - t > 120_000) throw new Error("nothing to replace: " + s.why);
    if (Date.now() - t > 3_600_000) throw new Error("no first replacement recorded in an hour");
    await sleep(3000);
  }
  say(`first replacement recorded, waiting its day: ${JSON.stringify(first)}`);
  await served.stop();
  served = undefined;
  eachRepoDb((db) => { db.prepare("UPDATE pack_guard_state SET first_at = first_at - 90000000 WHERE first_at IS NOT NULL").run(); });
  say("the day skipped in the stopped server's database");

  served = await start(NEW, "roots log");
  await api("POST", "/api/admin/repos/ada%2Fgithost/reclaim");
  t = Date.now();
  let quiet = 0;
  for (;;) {
    const s = await reclaim();
    const seen = JSON.stringify({ job: s.job, packs: s.packs_total, why: s.why, error: s.error, kept: s.guard?.kept_packs, held: s.guard?.held.length });
    if (seen !== last) say("reclaim: " + (last = seen).slice(0, 600));
    quiet = s.job === null && s.collect === null && !/^next rewrites/.test(s.why) ? quiet + 1 : 0;
    if (quiet >= 10) break;
    if (Date.now() - t > 5_400_000) throw new Error("clean-up didn't settle in 90 minutes");
    await sleep(3000);
  }
  const after = await reclaim();
  say(`settled: ${String(after.packs_total)} packs, ${String(after.bytes_total)} bytes; guard ${JSON.stringify(after.guard)}`);

  // The check that uses neither the root queries nor the list.
  const mirror = join(tmp, "mirror");
  git(tmp, ["clone", "-q", "--mirror", remote, mirror]);
  git(mirror, ["fsck", "--strict", "--no-progress"]);
  const missing: string[] = [];
  for (const [ref, sha] of listed) if (!holds(mirror, sha)) missing.push(`${ref} ${sha}`);
  for (const [n, sha] of pullHeads) if (!holds(mirror, sha)) missing.push(`pull ${String(n)} ${sha}`);
  let unopened = 0;
  for (const [n] of pullHeads) {
    const r = await api("GET", `/api/v3/repos/ada/githost/pulls/${String(n)}/files?per_page=1`, undefined, false);
    if (r.status !== 200) { unopened++; say(`pull ${String(n)} files: ${String(r.status)} ${r.text.slice(0, 200)}`); }
  }
  for (const [ref, sha] of listed) {
    if (!ref.startsWith("refs/heads/")) continue;
    const r = await api("GET", `/api/v3/repos/ada/githost/commits/${sha}`, undefined, false);
    if (r.status !== 200) { unopened++; say(`${ref} commit: ${String(r.status)} ${r.text.slice(0, 200)}`); }
  }
  say(`mirror clone: fsck clean; ${String(missing.length)} of ${String(listed.size + pullHeads.size)} kept refs and pull heads missing${missing.length > 0 ? ": " + missing.slice(0, 10).join("; ") : ""}; ${String(unopened)} didn't open`);

  // Putting a kept pack back, and restarting.
  const pick: string | undefined = after.guard?.first?.pack;
  let putBack = false;
  if (pick !== undefined && after.guard.kept_packs > 0) {
    const back = await api("POST", "/api/admin/repos/ada%2Fgithost/reclaim/guard", { action: "put-back", pack: pick }, false);
    say(`put back ${pick}: ${String(back.status)} ${back.text.slice(0, 300)}`);
    const again = join(tmp, "again");
    git(tmp, ["clone", "-q", "--mirror", remote, again]);
    git(again, ["fsck", "--strict", "--no-progress"]);
    const restart = await api("POST", "/api/admin/repos/ada%2Fgithost/reclaim/guard", { action: "restart" }, false);
    say(`with it back: a mirror clone passes fsck; restart: ${String(restart.status)}`);
    putBack = back.status === 200 && restart.status === 200;
  } else say("nothing kept to put back");

  // Covers, for a minute with nothing changing.
  const mark = Date.now();
  git(tmp, ["clone", "-q", remote, join(tmp, "plain")]);
  await sleep(60_000);
  const covers = lines.filter((x) => x.at >= mark && /cover/.test(x.l));
  say(`covers in the minute after a clone: ${String(covers.length)}: ${covers.map((x) => `+${String(((x.at - mark) / 1000).toFixed(1))}s ${x.l.slice(x.l.indexOf("packs: "), x.l.indexOf("packs: ") + 90)}`).join(" | ")}`);

  const ok = missing.length === 0 && unopened === 0 && (putBack || pick === undefined);
  code = ok ? 0 : 1;
  say(ok ? "PASSED" : "FAILED: see above");
} catch (e) {
  say("FAILED: " + String(e));
  // What packs: logged, the last 80 lines, so a failure says what clean-up did.
  for (const x of lines.slice(-80)) console.log("  log " + x.l.slice(0, 400));
} finally {
  await served?.stop();
  await idp.close();
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(code);
