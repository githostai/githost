#!/usr/bin/env node
// What older code makes of data this code has migrated: whether a deploy can be rolled back past its
// migrations (docs/selfhost/deploy.md, "The way back stops at the newest destructive migration"). Each
// Durable Object migrates as it first wakes on new code, nothing undoes a migration, and older code leaves an
// entry it doesn't know alone and runs on what it finds. So the only answer is to run it.
//
//   node tests/rollback/run.ts --from <commit> [--back <role,...>] [--report <file>]
//
// --back: only these Workers go back in 4 (`auth`, say), and the rest stay on this code, as a rollback leaves the
// Workers whose migrations it can't go past. Each side is built once, and 4 serves a mix of their outputs.
//
// One set of data, on one port, through five runs of the whole system:
//   1. `from` makes it: the backup suite's seed, and what this file adds (a comment that mentions an issue, and a
//      Project holding one), and it's read whole (tests/backup/snapshot.ts).
//   2. `from` again, as a control: what a restart alone changes isn't the migrations' doing.
//   3. this code: reading it whole wakes the objects, which migrates them.
//   4. `from` again, rolled back to: it's read whole, compared with 2, and written to.
//   5. this code again, as the next deploy: is what 4 wrote cleaned as 3 cleaned what 1 wrote? A migration
//      that's recorded never runs again.
// It fails when 4 can't read what 2 read, refuses a write, or leaves behind what a migration took out.
//
// `from` is built in a worktree of its own: minutes, and a few GB. Not in the gate: run it on a deploy whose
// migrations change what's stored, from the commit that's live.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { seed, PEOPLE, type Manifest } from "../backup/seed.ts";
import { files, unsettledCi } from "../backup/settled.ts";
import { compare, snapshot } from "../backup/snapshot.ts";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";

const root = resolve(import.meta.dirname, "../..");
const { values: flags } = parseArgs({
  options: {
    from: { type: "string" },
    back: { type: "string" },
    report: { type: "string" },
  },
});
if (flags.from === undefined)
  throw new Error("--from <commit>: the code to roll back to");
const from = flags.from;
const back = flags.back?.split(",").filter((x) => x !== "");

const work = mkdtempSync(join(tmpdir(), "githost-rollback-"));
const state = join(work, "state");
mkdirSync(state);
const TOKEN = randomBytes(16).toString("hex");
const CLAIM = randomBytes(32).toString("base64url");
const ROOT = "root";
const report: string[] = [];
const log = (s: string): void => {
  report.push(s);
  process.stderr.write(`[rollback] ${s}\n`);
};
const git = (...args: string[]): string =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

/** `from`'s checkout, its packages installed. */
function older(): string {
  try {
    git("cat-file", "-e", `${from}^{commit}`);
  } catch {
    git("fetch", "--quiet", "--depth=1", "origin", from);
  }
  const dir = join(work, "from");
  git("worktree", "add", "--quiet", "--detach", dir, from);
  execFileSync("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], {
    cwd: dir,
    stdio: ["ignore", "ignore", "inherit"],
    env: { ...process.env, GITHOST_SKIP_PREBUILD: "1" },
  });
  return dir;
}

const port = await servePort();
const base = `http://127.0.0.1:${String(port)}`;
const idp = await claimIdp(base, [ROOT, ...PEOPLE]);
let serving: ChildProcess | undefined;

async function stop(): Promise<void> {
  const child = serving;
  serving = undefined;
  if (child?.pid === undefined || child.exitCode !== null) return;
  const gone = new Promise<void>((done) => child.once("exit", () => done()));
  process.kill(-child.pid, "SIGTERM");
  const hard = setTimeout(() => process.kill(-child.pid!, "SIGKILL"), 30_000);
  await gone;
  clearTimeout(hard);
}

/**
 * Each side's Workers built once, and a mix: `back`'s Worker outputs from `old`, the rest from this code, served
 * by this code's serve with its engine and runner, as a deploy that left only `back` behind would run.
 */
function mixed(old: string, roles: readonly string[]): string {
  const prebuilt = (dir: string, name: string) => {
    const out = join(work, name);
    execFileSync(process.execPath, [join(dir, "scripts/prebuild.ts"), out], {
      cwd: dir,
      stdio: ["ignore", "ignore", "inherit"],
    });
    return out;
  };
  const olderBuilt = prebuilt(old, "built-older");
  const thisBuilt = prebuilt(root, "built-this");
  const mix = join(work, "built-mixed");
  cpSync(thisBuilt, mix, { recursive: true });
  for (const role of roles) {
    if (role === "engine")
      throw new Error("--back engine: its Container can't be mixed here");
    const output = `apps/${role}/.cloudflare/output`;
    if (!existsSync(join(olderBuilt, output)))
      throw new Error(`--back ${role}: the older build has no ${output}`);
    rmSync(join(mix, output), { recursive: true, force: true });
    cpSync(join(olderBuilt, output), join(mix, output), { recursive: true });
  }
  return mix;
}

/** Serve the code in `dir` on the one state. Answers where its log is. */
async function serve(
  dir: string,
  label: string,
  prebuilt?: string,
): Promise<string> {
  await stop();
  const out = join(work, `${label}.log`);
  writeFileSync(out, "");
  const t0 = Date.now();
  const child = spawn(
    process.execPath,
    [join(dir, "scripts/serve-system.ts")],
    {
      cwd: dir,
      env: {
        ...process.env,
        PORT: String(port),
        ACCEPTANCE_TOKEN: TOKEN,
        GITHOST_STATE_DIR: state,
        ADMIN_CLAIM: CLAIM,
        ...idp.env,
        ...(prebuilt !== undefined ? { GITHOST_PREBUILT: prebuilt } : {}),
      },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  serving = child;
  await new Promise<void>((ok, bad) => {
    child.once("exit", (code) =>
      bad(
        new Error(
          `${label}: serve exited (${String(code)}) before ready:\n${readFileSync(out, "utf8").split("\n").slice(-30).join("\n")}`,
        ),
      ),
    );
    for (const s of [child.stdout, child.stderr])
      createInterface({ input: s }).on("line", (l) => {
        appendFileSync(out, `${l}\n`);
        if (s === child.stdout && l.includes("ready")) ok();
      });
  });
  child.removeAllListeners("exit");
  log(`${label}: ready after ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  return out;
}

interface Said {
  readonly status: number;
  readonly json: unknown;
}
async function call(
  token: string,
  method: string,
  path: string,
  body?: object,
): Promise<Said> {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  let json: unknown = text;
  try {
    json = JSON.parse(text);
  } catch {
    // Text: shown as it is.
  }
  return { status: r.status, json };
}
const graphql = (token: string, query: string, variables: object) =>
  call(token, "POST", "/api/graphql", { query, variables });
/** The value at `path` in an answer, or a thrown account of it. */
function at<T>(r: Said, ...path: string[]): T {
  let v: unknown = r.json;
  for (const k of path) v = (v as Record<string, unknown> | null)?.[k];
  if (r.status >= 300 || v === undefined || v === null)
    throw new Error(
      `${path.join(".")}: ${String(r.status)} ${JSON.stringify(r.json).slice(0, 400)}`,
    );
  return v as T;
}

/** What this file adds to the seed: rows whose migrations rewrite them. */
interface Case {
  readonly repo: string;
  readonly mentioned: number;
  readonly project: string;
}
const ADD_ITEM =
  "mutation($p: ID!, $c: ID!) { addProjectV2ItemById(input: {projectId: $p, contentId: $c}) { item { id } } }";
const BEFORE = "quokkabefore";
const AFTER = "quokkaafter";

async function addCase(token: string): Promise<Case> {
  const repo = at<string>(
    await call(token, "POST", "/api/v3/user/repos", {
      name: "rollback",
      auto_init: true,
    }),
    "full_name",
  );
  const R = `/api/v3/repos/${repo}`;
  const issue = async (title: string, body: string) =>
    call(token, "POST", `${R}/issues`, { title, body });
  const mentioned = await issue("Mentioned", "An issue's own text");
  const n = at<number>(mentioned, "number");
  const other = at<number>(await issue("Mentions", "Nothing yet"), "number");
  at(
    await call(token, "POST", `${R}/issues/${String(other)}/comments`, {
      body: `The ${BEFORE} sentence names #${String(n)}.`,
    }),
    "id",
  );
  const owner = at<string>(await call(token, "GET", "/api/v3/user"), "node_id");
  const project = at<string>(
    await graphql(
      token,
      'mutation($o: ID!) { createProjectV2(input: {ownerId: $o, title: "Rollback"}) { projectV2 { id } } }',
      { o: owner },
    ),
    "data",
    "createProjectV2",
    "projectV2",
    "id",
  );
  at(
    await graphql(token, ADD_ITEM, {
      p: project,
      c: at<string>(mentioned, "node_id"),
    }),
    "data",
    "addProjectV2ItemById",
  );
  return { repo, mentioned: n, project };
}

async function readCase(token: string, c: Case): Promise<unknown> {
  const R = `/api/v3/repos/${c.repo}`;
  return {
    timeline: await call(
      token,
      "GET",
      `${R}/issues/${String(c.mentioned)}/timeline`,
    ),
    events: await call(token, "GET", `${R}/events`),
    activity: await call(token, "GET", `/api/v3/users/${ROOT}/events`),
    project: await graphql(
      token,
      "query($p: ID!) { node(id: $p) { ... on ProjectV2 { title items(first: 20) { nodes { type content { ... on Issue { number title body state } } } } } } }",
      { p: c.project },
    ),
  };
}

/** Everyday writes on the data as it stands: what was refused or failed. */
async function writeCase(token: string, c: Case): Promise<string[]> {
  const R = `/api/v3/repos/${c.repo}`;
  const bad: string[] = [];
  const did = async (what: string, r: Promise<Said>): Promise<Said> => {
    const s = await r;
    const errors = (s.json as { errors?: unknown } | null)?.errors;
    if (s.status >= 300 || errors !== undefined)
      bad.push(
        `${what}: ${String(s.status)} ${JSON.stringify(s.json).slice(0, 300)}`,
      );
    return s;
  };
  const made = await did(
    "opening an issue",
    call(token, "POST", `${R}/issues`, { title: "After", body: "Later" }),
  );
  const { number, node_id } = made.json as { number: number; node_id: string };
  await did(
    "a comment that mentions an issue",
    call(token, "POST", `${R}/issues/${String(number)}/comments`, {
      body: `The ${AFTER} sentence names #${String(c.mentioned)}.`,
    }),
  );
  await did(
    "editing an issue that's in a Project",
    call(token, "PATCH", `${R}/issues/${String(c.mentioned)}`, {
      title: "Mentioned, renamed",
    }),
  );
  await did(
    "committing a file",
    call(token, "PUT", `${R}/contents/after.txt`, {
      message: "After",
      content: Buffer.from("after\n").toString("base64"),
    }),
  );
  await did(
    "adding to a Project",
    graphql(token, ADD_ITEM, { p: c.project, c: node_id }),
  );
  await did(
    "making a repository",
    call(token, "POST", "/api/v3/user/repos", { name: "after" }),
  );
  return bad;
}

/** Where `words` are stored in the Durable Objects: table.column, with how many rows. */
function stored(words: string): Map<string, number> {
  const found = new Map<string, number>();
  for (const f of files(state)) {
    const db = new DatabaseSync(f, { readOnly: true });
    try {
      for (const { name } of db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%fts%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
        )
        .all() as { name: string }[])
        for (const { name: column } of db
          .prepare("SELECT name FROM pragma_table_info(?)")
          .all(name) as { name: string }[]) {
          const { n } = db
            .prepare(
              `SELECT COUNT(*) AS n FROM "${name}" WHERE instr(CAST("${column}" AS TEXT), ?) > 0`,
            )
            .get(words) as { n: number };
          if (n > 0)
            found.set(
              `${name}.${column}`,
              (found.get(`${name}.${column}`) ?? 0) + n,
            );
        }
    } finally {
      db.close();
    }
  }
  return found;
}
const told = (m: Map<string, number>): string =>
  m.size === 0
    ? "nowhere"
    : [...m].map(([k, n]) => `${k} (${String(n)})`).join(", ");

/** The server's own errors in a run's log, each said once. */
const errorsIn = (file: string): string[] => [
  ...new Set(
    readFileSync(file, "utf8")
      .split("\n")
      .filter((l) =>
        /SQLITE_ERROR|no such (table|column)|Uncaught|TypeError|constraint failed/.test(
          l,
        ),
      )
      .map((l) => l.slice(0, 300)),
  ),
];

const failures: string[] = [];
try {
  log(
    `from ${git("rev-parse", "--short=12", "HEAD")} back to ${from}${back === undefined ? "" : `, only ${back.join(", ")}`}`,
  );
  const old = older();
  await serve(old, "1-older");
  const { token: admin, session: adminSession } = await claimFirstAdminSession(
    base,
    CLAIM,
    ROOT,
  );
  const manifest: Manifest = await seed({
    base,
    admin,
    adminSession,
    acceptance: TOKEN,
    work: join(work, "git"),
  });
  const added = await addCase(admin);
  for (
    let t = Date.now();
    unsettledCi(state).length > 0 && Date.now() - t < 600_000;
  )
    await new Promise((r) => setTimeout(r, 1000));
  const read = async (label: string): Promise<unknown> => ({
    seeded: await snapshot({
      base,
      admin,
      manifest,
      work: join(work, `snap-${label}`),
    }),
    added: await readCase(admin, added),
  });
  const first = await read("1");
  const wordsFirst = stored(BEFORE);

  await serve(old, "2-older-restarted");
  const control = await read("2");
  const restart = new Set(compare(first, control).map((d) => d.split(":")[0]));
  log(`a restart alone changes ${String(restart.size)} values: not counted`);

  await serve(root, "3-this-code");
  const migrated = compare(control, await read("3"));
  log(
    `this code reads ${String(migrated.length)} values otherwise than the older:\n  ${migrated.slice(0, 25).join("\n  ")}`,
  );
  const wordsMigrated = stored(BEFORE);
  log(
    `the mention's words were stored in ${told(wordsFirst)}; migrated, in ${told(wordsMigrated)}`,
  );

  const rolledBack =
    back === undefined
      ? await serve(old, "4-older-rolled-back")
      : await serve(root, `4-${back.join("-")}-back`, mixed(old, back));
  const lost = compare(control, await read("4")).filter(
    (d) => !restart.has(d.split(":")[0]),
  );
  log(`rolled back, the older code misreads ${String(lost.length)} values`);
  if (lost.length > 0)
    failures.push(
      `rolled back, ${from} reads these otherwise than before:\n  ${lost.slice(0, 60).join("\n  ")}`,
    );
  const refused = await writeCase(admin, added);
  log(`rolled back, ${String(refused.length)} of its everyday writes failed`);
  if (refused.length > 0)
    failures.push(`rolled back, it fails at:\n  ${refused.join("\n  ")}`);
  await new Promise((r) => setTimeout(r, 10_000));
  const errors = errorsIn(rolledBack);
  if (errors.length > 0)
    failures.push(`rolled back, its log has:\n  ${errors.join("\n  ")}`);
  const wordsWritten = stored(AFTER);

  await serve(root, "5-this-code-again");
  await read("5");
  const wordsLeft = stored(AFTER);
  log(
    `a mention written while rolled back was stored in ${told(wordsWritten)}; deployed again, in ${told(wordsLeft)}`,
  );
  const left = [...wordsLeft.keys()].filter(
    (k) => wordsFirst.has(k) && !wordsMigrated.has(k),
  );
  if (left.length > 0)
    failures.push(
      `deployed again, what was written while rolled back still holds what the migrations take out, in ${left.join(", ")}: a recorded migration doesn't run twice`,
    );
} catch (e) {
  failures.push(`error: ${(e as Error).stack ?? String(e)}`);
} finally {
  await stop();
  await idp.close();
}
const ending =
  failures.length === 0
    ? "rollback: the older code runs on this code's data"
    : `rollback${back === undefined ? "" : ` of ${back.join(", ")}`}: NOT SAFE\n\n${failures.join("\n\n")}`;
if (flags.report !== undefined)
  writeFileSync(flags.report, `${report.join("\n")}\n${ending}\n`);
console.log(`${report.join("\n")}\n\n${ending}`);
try {
  git("worktree", "remove", "--force", join(work, "from"));
} catch {
  // Never added.
}
if (failures.length === 0) rmSync(work, { recursive: true, force: true });
process.exit(failures.length === 0 ? 0 : 1);
