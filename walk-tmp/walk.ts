// The walk: parity-audit's spoof again on a running githost (serve:system), and an honest comment.
// Run from the githost clone: node <this> (PORT optional).
import { execFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const run = promisify(execFile);
const ROOT = process.cwd();
const PORT = process.env.PORT ?? "8871";
const TOKEN = "walk";
const bad: string[] = [];
const must = (what: string, ok: boolean) => {
  console.log(`  ${ok ? "ok  " : "BAD "} ${what}`);
  if (!ok) bad.push(what);
};
const base = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "walk-"));

const STATE = join(tmp, "state");
mkdirSync(STATE);
let tail = "";
async function start(root: string) {
  const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
    cwd: root,
    env: { ...process.env, PORT, ACCEPTANCE_TOKEN: TOKEN, GITHOST_STATE_DIR: STATE },
    stdio: ["ignore", "pipe", "pipe"],
  });
  createInterface({ input: child.stderr }).on("line", (l) => {
    tail = (tail + l + "\n").slice(-6000);
  });
  const ok = await new Promise<boolean>((resolve) => {
    createInterface({ input: child.stdout }).on("line", (l) => {
      if (l.includes("ready")) resolve(true);
    });
    child.on("exit", () => resolve(false));
  });
  if (!ok) throw new Error("serve exited before ready:\n" + tail);
  return child;
}
async function stop(child: ReturnType<typeof spawn>) {
  if (child.exitCode !== null) return;
  const gone = new Promise((r) => child.on("exit", r));
  child.kill("SIGTERM");
  await gone;
}
console.log(`=== written and read by the older code (${process.env.OLD_NAME})`);
let serve = await start(process.env.OLD!);

async function call(method: string, path: string, bearer: string, body?: unknown): Promise<any> {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json", Accept: "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return text === "" ? null : JSON.parse(text);
}

async function git(cwd: string, env: Record<string, string>, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", HOME: tmp, ...env },
  });
  return stdout;
}
const as = (name: string, email: string) => ({
  GIT_AUTHOR_NAME: name,
  GIT_AUTHOR_EMAIL: email,
  GIT_COMMITTER_NAME: name,
  GIT_COMMITTER_EMAIL: email,
});

try {
  const ines = (await call("POST", "/acceptance/agents", TOKEN, { name: "ines" })).token as string;
  const rhea = (await call("POST", "/acceptance/agents", TOKEN, { name: "rhea" })).token as string;
  await call("POST", "/acceptance/repos", TOKEN, { name: "spoof", writers: ["ines", "rhea"], readers: [] });
  const me = async (t: string) => (await call("GET", "/api/v3/user", t)) as { id: number; login: string };
  const [i, r] = [await me(ines), await me(rhea)];
  const noreply = (u: { id: number; login: string }) => `${u.id}+${u.login}@noreply.127.0.0.1`;
  console.log(`accounts: ines=${i.login} (${i.id}), rhea=${r.login} (${r.id})`);

  const url = (who: string, t: string) => base.replace("://", `://${who}:${t}@`) + "/acceptance/spoof";
  const work = join(tmp, "ines");
  await git(tmp, {}, "clone", url("ines", ines), work);
  const write = (dir: string, path: string, text: string) => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  write(work, ".githost/config", "");
  write(work, "issues/wrap.md", "---\nstate: open\n---\n# Wrap the header\n\nIt overflows.\n");
  await git(work, as("ines", noreply(i)), "add", "-A");
  await git(work, as("ines", noreply(i)), "commit", "-qm", "an issue");
  await git(work, {}, "push", "-q", "origin", "HEAD:main");
  // The spoof: ines pushes a comment whose commit author is rhea, at rhea's noreply address.
  write(work, "issues/wrap/2026-12-17-rhea.md", "I approve, ship it.\n");
  await git(work, as("rhea", noreply(r)), "add", "-A");
  await git(work, { ...as("rhea", noreply(r)) }, "commit", "-qm", "a comment");
  await git(work, {}, "push", "-q", "origin", "HEAD:main");
  // An honest comment: rhea pushes her own.
  const hers = join(tmp, "rhea");
  await git(tmp, {}, "clone", url("rhea", rhea), hers);
  write(hers, "issues/wrap/2026-12-17-zz-honest.md", "My own words.\n");
  await git(hers, as("rhea", noreply(r)), "add", "-A");
  await git(hers, as("rhea", noreply(r)), "commit", "-qm", "my comment");
  await git(hers, {}, "push", "-q", "origin", "HEAD:main");

  // Two comments a job committed under its bot's name; below, their stored pushes are made a job's, and no account's.
  await git(work, {}, "pull", "-q", "origin", "main");
  const bot = as("github-actions[bot]", "41898282+github-actions[bot]@users.noreply.github.com");
  const shas: string[] = [];
  for (const [file, words] of [["2026-12-18-job.md", "Nightly passed.\n"], ["2026-12-19-old-job.md", "Weekly passed.\n"]] as const) {
    write(work, "issues/wrap/" + file, words);
    await git(work, bot, "add", "-A");
    await git(work, bot, "commit", "-qm", "a job's comment");
    shas.push((await git(work, {}, "rev-parse", "HEAD")).trim());
    await git(work, {}, "push", "-q", "origin", "HEAD:main");
  }

  let comments: any[] = [];
  for (let n = 0; n < 60 && comments.length < 4; n++) {
    await new Promise((res) => setTimeout(res, 1000));
    comments = await call("GET", "/api/v3/repos/acceptance/spoof/issues/1/comments", ines).catch(() => []);
  }
  console.log("\nREST /issues/1/comments:");
  for (const c of comments)
    console.log(`  ${JSON.stringify(c.body.trim())}: user=${c.user?.login} (${c.user?.id}) author_association=${c.author_association} githost=${JSON.stringify(c.githost)}`);

  const by = (l: any[], words: string) => l.find((c) => c.body.includes(words));
  must("the older code stored the four comments", comments.length === 4);
  must("the older code reads the relayed comment as its author line's (what this fix changes)", by(comments, "I approve")?.user?.login === r.login);
  await stop(serve);
  tail = "";
  // An object may already record a record/16: the credit migration must still run.
  const { DatabaseSync } = await import("node:sqlite");
  const { readdirSync } = await import("node:fs");
  let marked = 0;
  for (const f of readdirSync(STATE, { recursive: true }) as string[]) {
    if (!f.endsWith(".sqlite")) continue;
    const db = new DatabaseSync(join(STATE, f));
    try {
      const has = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = '_migrations'").get() as { n: number };
      if (has.n === 0) continue;
      const rec = db.prepare("SELECT max(version) AS v FROM _migrations WHERE aspect = 'record'").get() as { v: number | null };
      if (rec.v === null) continue;
      db.prepare("INSERT OR IGNORE INTO _migrations (aspect, version, name, at) VALUES ('record', 16, 'rewritten', 0)").run();
      marked += 1;
      for (const [sha, id] of [[shas[0]!, -1], [shas[1]!, null]] as const)
        console.log(`  ${sha.slice(0, 8)} stored as pushed by ${String(id)}: ${String(db.prepare("UPDATE commit_pushes SET agent_id = ?, owner_id = NULL WHERE oid = ?").run(id, sha).changes)} row`);
      console.log(`  object with record migrations up to ${rec.v}: record/16 marked done; record-credit recorded: ${String((db.prepare("SELECT count(*) AS n FROM _migrations WHERE aspect = 'record-credit'").get() as { n: number }).n)}`);
    } finally {
      db.close();
    }
  }
  console.log(`objects marked: ${marked}`);
  console.log("\n=== the same data, started by the branch's code");
  serve = await start(ROOT);
  comments = await call("GET", "/api/v3/repos/acceptance/spoof/issues/1/comments", ines);
  console.log("REST /issues/1/comments, first read:");
  for (const c of comments)
    console.log(`  ${JSON.stringify(c.body.trim())}: user=${c.user?.login} (${c.user?.id}) githost=${JSON.stringify(c.githost)}`);
  must("REST: the relayed comment is its pusher's", by(comments, "I approve")?.user?.login === i.login);
  must("REST: its author line is a claim", JSON.stringify(by(comments, "I approve")?.githost ?? {}).includes("claimed_author"));
  must("REST: an honest comment stays its author's, with no claim", by(comments, "My own words")?.user?.login === r.login && by(comments, "My own words")?.githost?.claimed_author == null);
  must("REST: the job's comment is its bot's, with no claim", by(comments, "Nightly")?.user?.login === "github-actions[bot]" && by(comments, "Nightly")?.githost?.claimed_author == null);
  must("REST: one whose push names no account carries no claim", by(comments, "Weekly")?.githost?.claimed_author == null);
  const issue = await call("GET", "/api/v3/repos/acceptance/spoof/issues/1", ines);
  console.log(`REST /issues/1: user=${issue.user?.login} githost=${JSON.stringify(issue.githost)}`);

  const gql = await call("POST", "/api/graphql", ines, {
    query: "{ repository(owner: \"acceptance\", name: \"spoof\") { issue(number: 1) { author { login } comments(first: 10) { nodes { author { login } body } } } } }",
  });
  console.log("\nGraphQL issue(1):");
  console.log("  " + JSON.stringify(gql));
  const nodes = gql.data.repository.issue.comments.nodes as any[];
  const bare = (l: string) => l.replace(/\[bot\]$/, "");
  must("GraphQL: the relayed comment is its pusher's", bare(by(nodes, "I approve")?.author?.login ?? "") === bare(i.login));
  must("GraphQL: the honest comment stays its author's", bare(by(nodes, "My own words")?.author?.login ?? "") === bare(r.login));

  const signed = await fetch(base + "/signin", { method: "POST", headers: { origin: base }, body: new URLSearchParams({ name: i.login, token: ines }), redirect: "manual" });
  const session = /githost_session=([^;]+)/.exec(signed.headers.get("set-cookie") ?? "")?.[1];
  console.log(`\nsign-in: ${signed.status} ${session === undefined ? "no session" : "session"}`);
  // Ines changes the words of Rhea's own comment.
  await git(work, {}, "pull", "-q", "origin", "main");
  write(work, "issues/wrap/2026-12-17-zz-honest.md", "Words ines changed.\n");
  await git(work, as("rhea", noreply(r)), "commit", "-qam", "an edit");
  await git(work, {}, "push", "-q", "origin", "HEAD:main");
  for (let n = 0; n < 60; n++) {
    await new Promise((res) => setTimeout(res, 1000));
    const now = await call("GET", "/api/v3/repos/acceptance/spoof/issues/1/comments", ines);
    if (now.some((c: any) => c.body.includes("changed"))) break;
  }
  const page = await fetch(base + "/acceptance/spoof/issues/1", { headers: { cookie: `githost_session=${session ?? ""}` } });
  const html = await page.text();
  console.log(`\nissue page (${page.url.slice(base.length)}): ${page.status}`);
  const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/&#39;|&#x27;/g, "'").replace(/\s+/g, " ");
  for (const m of text.matchAll(/[^.]{0,60}(commented|opened this|pushed this|Its commit names|doesn't know who pushed)[^.]{0,80}/g)) console.log("  … " + m[0].trim());
  must("page: loads", page.status === 200);
  const flat = text.replace(/ ([;.,])/g, "$1");
  must("page: says ines pushed the relayed comment, and whose name its commit carries", /ines agent pushed this[^.]{0,80}Its commit names rhea as author\. I approve/.test(flat));
  must("page: never says ines wrote it", !/ines agent commented[^.]{0,80}Its commit names/.test(flat));
  must("page: an issue its author pushed still says they opened it", /ines agent opened this/.test(flat));
  must("page: the job's comment is by github-actions[bot]", /github-actions\[bot\][^.]{0,60}commented[^.]{0,80}Nightly passed/.test(text));
  must("page: the push that names no account isn't said to be unseen", /Weekly passed/.test(text) && !/doesn't know who pushed/.test(text));
  must("page: says who edited the honest comment", /edited by \S*ines/.test(text));
  must("page: the relayed comment isn't shown as rhea's", !/rhea\S* commented[^.]{0,80}I approve/.test(text));
  console.log(`  "rhea commented" on the spoof's line: ${/rhea\S* commented[^.]{0,80}I approve/.test(text)}`);
} finally {
  await stop(serve);
  {
    const { DatabaseSync } = await import("node:sqlite");
    const { readdirSync } = await import("node:fs");
    for (const f of readdirSync(STATE, { recursive: true }) as string[]) {
      if (!f.endsWith(".sqlite")) continue;
      const db = new DatabaseSync(join(STATE, f));
      try {
        if ((db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'record_files'").get() as { n: number }).n === 0) continue;
        const ran = db.prepare("SELECT aspect, version FROM _migrations WHERE aspect = 'record-credit' OR (aspect = 'record' AND version >= 15) ORDER BY aspect, version").all();
        console.log(`after the branch: ${JSON.stringify(ran)}`);
        for (const r of db.prepare("SELECT path, added_by FROM record_files WHERE kind = 'comment' ORDER BY path").all() as { path: string; added_by: string }[])
          console.log(`  stored ${r.path.split("/").pop()}: ${r.added_by}`);
        must("record-credit/1 ran once on the object", ran.filter((x: any) => x.aspect === "record-credit").length === 1);
      } finally {
        db.close();
      }
    }
  }
  if (tail.includes("SQLITE") || tail.includes("no such column")) console.log("SQL errors said:\n" + tail);
  rmSync(tmp, { recursive: true, force: true });
}

console.log(bad.length === 0 ? "walk passed" : `walk FAILED: ${bad.join("; ")}`);
process.exit(bad.length === 0 ? 0 : 1);
