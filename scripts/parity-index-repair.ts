// A parity check by use, not for main: does a repository's code index come back when its stored file is gone or
// damaged? It seeds an instance, makes four repositories, stops the instance, breaks three of their indexes in
// its own R2, starts it cold, and searches: first as it is, then after a push to each. Before that, on the same
// instance, it uses the deployments API with gh.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const work = mkdtempSync(join(tmpdir(), "index-"));
const PORT = "8790";
const B = `http://127.0.0.1:${PORT}`;
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const say = (...a: unknown[]): void => { console.log(`[${String(Math.round((Date.now() - t0) / 1000))} s]`, ...a); };

let demo: ChildProcess | undefined;
/** The engine's and Repo's own words about search, kept to show why. */
const heard: string[] = [];
async function up(): Promise<void> {
  const child = spawn(process.execPath, ["scripts/demo-team.ts", work], { env: { ...process.env, PORT }, stdio: ["ignore", "pipe", "pipe"] });
  demo = child;
  await new Promise<void>((ready, fail) => {
    child.on("exit", (c) => { fail(new Error(`demo-team exited ${String(c)}`)); });
    const read = (d: Buffer): void => {
      for (const l of d.toString().split("\n")) {
        if (/search|segment|index of r/i.test(l)) heard.push(l.slice(0, 260));
        if (l.startsWith("demo-team: http")) ready();
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
  });
}
async function down(): Promise<void> {
  const child = demo;
  if (child === undefined) return;
  const gone = new Promise((r) => child.once("exit", r));
  child.kill("SIGTERM");
  await gone;
  await pause(3000);
}
process.on("exit", () => demo?.kill("SIGTERM"));

await up();
const token = (JSON.parse(readFileSync(join(work, "seed.json"), "utf8")) as { token: string }).token;
// What the server answers is printed as it came, so it stays unknown-shaped here.
const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; json: any; text: string }> => {
  const r = await fetch(B + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await r.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json, text };
};
const b64 = (s: string): string => Buffer.from(s).toString("base64");
/** Deployments, their statuses and environments with `gh api`, as docs/api/deployments.md has them. */
async function deployments(): Promise<void> {
  say("## deployments, with gh api");
  const r = await api("POST", "/api/v3/user/repos", { name: "deploys", auto_init: true });
  const R = `repos/${String(r.json.full_name)}`;
  const env = { PATH: process.env.PATH ?? "", HOME: work, GH_HOST: "github.localhost", GH_TOKEN: token, GH_ENTERPRISE_TOKEN: token, HTTP_PROXY: B, GH_CONFIG_DIR: join(work, "gh"), GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };
  const gh = async (want: string, method: string, path: string, body?: unknown): Promise<any> => {
    if (method !== "GET") await pause(800);
    const x = spawnSync("gh", ["api", "-i", "-X", method, path, ...(body === undefined ? [] : ["--input", "-"])], { env, encoding: "utf8", timeout: 30_000, ...(body === undefined ? {} : { input: JSON.stringify(body) }) });
    const [head = "", ...rest] = x.stdout.split(/\r?\n\r?\n/);
    const status = /^HTTP\/\S+ (\d+)/.exec(head)?.[1] ?? "none";
    const text = rest.join("\n\n").trim();
    say(`${status === want ? "ok  " : "FAIL"} ${status} (want ${want}) ${method} ${path.replace(R, "…")}`, text.slice(0, 260), status === "none" ? x.stderr.slice(0, 200) : "");
    try { return JSON.parse(text); } catch { return null; }
  };
  const one = await gh("201", "POST", `${R}/deployments`, { ref: "main", environment: "staging", description: "first", payload: { build: 1 }, required_contexts: [] });
  const s1 = await gh("201", "POST", `${R}/deployments/${String(one?.id)}/statuses`, { state: "success", environment_url: "https://example.com", description: "up" });
  await gh("200", "GET", `${R}/deployments/${String(one?.id)}/statuses/${String(s1?.id)}`);
  const two = await gh("201", "POST", `${R}/deployments`, { ref: "main", environment: "staging", required_contexts: [] });
  await gh("201", "POST", `${R}/deployments/${String(two?.id)}/statuses`, { state: "success" });
  const list = await gh("200", "GET", `${R}/deployments?environment=STAGING`);
  say("newest first:", list?.[0]?.id === two?.id && list?.[1]?.id === one?.id);
  const states = await gh("200", "GET", `${R}/deployments/${String(one?.id)}/statuses`);
  say("the first went inactive when the second succeeded:", states?.[0]?.state);
  await gh("422", "DELETE", `${R}/deployments/${String(two?.id)}`);
  await gh("204", "DELETE", `${R}/deployments/${String(one?.id)}`);
  await gh("404", "GET", `${R}/deployments/${String(one?.id)}`);
  await gh("422", "POST", `${R}/deployments`, { ref: "no-such-branch" });
  const head = await api("GET", `/api/v3/${R}/git/ref/heads/main`);
  await gh("201", "POST", `${R}/statuses/${String(head.json?.object?.sha)}`, { state: "failure", context: "build" });
  await gh("409", "POST", `${R}/deployments`, { ref: "main" });
  await gh("200", "GET", `${R}/environments`);
  await gh("200", "PUT", `${R}/environments/${encodeURIComponent("qa/eu")}`, {});
  await gh("200", "GET", `${R}/environments/${encodeURIComponent("qa/eu")}`);
  await gh("422", "PUT", `${R}/environments/staging`, { wait_timer: 30 });
  await gh("204", "DELETE", `${R}/environments/${encodeURIComponent("qa/eu")}`);
  await gh("404", "GET", `${R}/environments/${encodeURIComponent("qa/eu")}`);
  const signedOut = await fetch(`${B}/api/v3/${R}/deployments`);
  say("signed out, on a private repository:", signedOut.status);
}
await deployments().catch((e: unknown) => { say("FAIL deployments stopped:", String(e).slice(0, 300)); });

const kinds = ["control", "missing", "unreadable", "quiet"] as const;
type Kind = (typeof kinds)[number];
const made: Record<string, { full: string; id: number }> = {};
for (const k of kinds) {
  const r = await api("POST", "/api/v3/user/repos", { name: `index-${k}`, auto_init: true });
  if (r.status !== 201) throw new Error(`no repository: ${String(r.status)} ${r.text.slice(0, 200)}`);
  made[k] = { full: String(r.json.full_name), id: Number(r.json.id) };
  await pause(800);
  await api("PUT", `/api/v3/repos/${made[k].full}/contents/src/first.ts`, { message: "First", content: b64("export const pelican = 1;\n// pelican again\n") });
  await pause(800);
}
const full = (k: Kind): string => made[k]?.full ?? "";
const look = async (k: Kind, word: string): Promise<string> => {
  const s = await api("GET", `/api/v3/search/code?q=${encodeURIComponent(`${word} repo:${full(k)}`)}`);
  const body = s.status === 200 ? `${String(s.json.total_count)} found, incomplete_results ${String(s.json.incomplete_results)}` : s.text.slice(0, 200);
  const i = await api("GET", `/api/v3/search/index/${full(k)}`);
  const tip = await api("GET", `/api/v3/repos/${full(k)}/git/ref/heads/main`);
  return `${String(s.status)} ${body}; index ${i.json?.indexed === tip.json?.object?.sha ? "current" : "behind"}, ${String(i.json?.segments)} segment(s)`;
};
const round = async (label: string, word: string): Promise<Record<string, string>> => {
  const out: Record<string, string> = {};
  for (const k of kinds) out[k] = await look(k, word);
  say(label, JSON.stringify(out, null, 1));
  return out;
};
const wait = async (word: string, minutes: number): Promise<void> => {
  const last: Record<string, string> = {};
  const end = Date.now() + minutes * 60_000;
  while (Date.now() < end) {
    let good = true;
    for (const k of kinds) {
      const now = await look(k, word);
      if (now !== last[k]) say(`"${word}" in ${k}:`, now);
      last[k] = now;
      if (!/^200 [1-9]\d* found, incomplete_results false; index current/.test(now)) good = false;
    }
    if (good) { say(`"${word}": every repository answers`); return; }
    await pause(15_000);
  }
  say(`"${word}": stopped waiting after ${String(minutes)} min`);
};
say("## before"); await wait("pelican", 4);
await round("healthy", "pelican");
await down();

say("## breaking the stored files");
const files = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(d, e.name)) : [join(d, e.name)]));
const all = files(join(work, "state"));
let broke = 0;
for (const f of all.filter((x) => x.endsWith(".sqlite"))) {
  const db = new DatabaseSync(f);
  const has = db.prepare("SELECT name FROM sqlite_master WHERE name = '_mf_objects'").get() !== undefined;
  if (has) {
    const rows = db.prepare("SELECT key, blob_id, size FROM _mf_objects WHERE key LIKE 'search/%'").all() as { key: string; blob_id: string; size: number }[];
    for (const k of kinds) {
      for (const row of rows.filter((r) => r.key.split("/")[1]?.replace(/^\D+/, "") === String(made[k]?.id))) {
        const blob = all.find((x) => x.endsWith(`/${row.blob_id}`));
        say(k, row.key.split("/").slice(0, 2).join("/"), `${String(row.size)} bytes`, blob === undefined ? "NO BLOB" : "");
        if (k === "missing") { db.prepare("DELETE FROM _mf_objects WHERE key = ?").run(row.key); if (blob !== undefined) rmSync(blob); broke++; }
        if (blob === undefined) continue;
        const data = Buffer.from(readFileSync(blob));
        if (k === "unreadable") { data.fill(0, 0, 64); writeFileSync(blob, data); broke++; }
        // The postings only: the file still opens, and the list of where each word is is blank.
        if (k === "quiet") { data.fill(0, Number(data.readBigUInt64LE(48))); writeFileSync(blob, data); broke++; }
      }
    }
  }
  db.close();
}
say("broke", broke, "file(s)");
if (broke < 3) throw new Error("the stored indexes weren't found: nothing to judge");
// The engine's disk is a copy: emptied, as a Container's is after a deploy or a sleep.
if (existsSync(join(work, "state", "engine"))) rmSync(join(work, "state", "engine"), { recursive: true });

heard.length = 0;
await up();
say("## started cold on broken indexes");
await round("first search", "pelican");
const page = await fetch(`${B}/${full("missing")}/search?q=pelican&type=code`, { headers: { cookie: `githost_session=${(JSON.parse(readFileSync(join(work, "seed.json"), "utf8")) as { session: string }).session}` } });
const words = (await page.text()).replace(/<(script|style)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
say("the search page, index missing:", page.status, words.slice(words.indexOf("pelican"), words.indexOf("pelican") + 700));
// A search asks for a build at most every 10 minutes, and a failed build is tried again after 5.
await wait("pelican", 13);
say("what the instance said:", [...new Set(heard)].slice(0, 12));

heard.length = 0;
say("## a push to each");
for (const k of kinds) { const r = await api("PUT", `/api/v3/repos/${full(k)}/contents/src/second.ts`, { message: "Second", content: b64("export const heron = 2;\n") }); say(k, r.status); await pause(800); }
await wait("heron", 8);
await round("the older file, after the push", "pelican");
say("what the instance said:", [...new Set(heard)].slice(0, 16));

heard.length = 0;
say("## a force push to history without the first file (the engine rebuilds from nothing then)");
for (const k of kinds) {
  const R = `/api/v3/repos/${full(k)}`;
  const log = await api("GET", `${R}/commits?per_page=100`);
  const root = log.json?.at(-1);
  const tree = await api("POST", `${R}/git/trees`, { base_tree: root?.commit?.tree?.sha, tree: [{ path: "src/third.ts", mode: "100644", type: "blob", content: "export const pelican = 3; // egret\n" }] });
  const c = await api("POST", `${R}/git/commits`, { message: "Third", tree: tree.json?.sha, parents: [root?.sha] });
  const m = await api("PATCH", `${R}/git/refs/heads/main`, { sha: c.json?.sha, force: true });
  say(k, m.status, m.status === 200 ? "" : m.text.slice(0, 160)); await pause(800);
}
await wait("egret", 7);
await round("at the end", "pelican");
say("what the instance said:", [...new Set(heard)].slice(0, 16));
await down();
process.exit(0);
