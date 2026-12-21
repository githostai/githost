#!/usr/bin/env node
// A person takes a copy of their own repository, with the command they'd run (`pnpm data export`,
// docs/selfhost/data.md) and their own token: its git, its issues and who has access are in it, it
// checks as whole, and it says so when a file is changed. Nobody else can take one.
//   node tests/api/export.ts --serve     (its own serve:system on a free port)
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { servePort } from "../port.ts";
import { startSystem, type Account, type System } from "./system.ts";

if (!process.argv.includes("--serve")) {
  console.error("usage: [PORT=<port>] node tests/api/export.ts --serve");
  process.exit(2);
}
const tmp = mkdtempSync(join(tmpdir(), "githost-export-"));
const DATA = resolve(import.meta.dirname, "../../scripts/data.ts");
let failures = 0;

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  const t = Date.now();
  try {
    await fn();
    console.log(`PASS ${name} (${String(Date.now() - t)} ms)`);
  } catch (e) {
    failures++;
    const why = `${name}: ${e instanceof Error ? e.message : String(e)}`;
    console.log(`FAIL ${why}`);
    if (process.env["GITHUB_ACTIONS"] === "true")
      console.log(`::error::${why.replaceAll("\n", "%0A")}`);
  }
}

function assert(ok: boolean, why: string): asserts ok {
  if (!ok) throw new Error(why);
}

const git = (args: readonly string[], cwd: string): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();

/** A table of the export, each row by column. */
function rowsOf(dir: string, table: string): Record<string, unknown>[] {
  const [head = "", ...rows] = readFileSync(
    join(dir, "tables", `${table}.jsonl`),
    "utf8",
  )
    .split("\n")
    .filter((l) => l !== "");
  const { columns } = JSON.parse(head) as { columns: string[] };
  return rows.map((l) => {
    const row = JSON.parse(l) as unknown[];
    return Object.fromEntries(columns.map((c, i) => [c, row[i]]));
  });
}

async function run(system: System): Promise<void> {
  /** The command, as `who`: its exit code and what it said. */
  const data = (who: Account, ...args: readonly string[]) => {
    const r = spawnSync(process.execPath, [DATA, ...args], {
      env: {
        ...process.env,
        GITHOST_URL: system.base,
        GITHOST_TOKEN: who.token,
      },
      encoding: "utf8",
    });
    return { code: r.status, said: r.stderr };
  };
  const ada = await system.person("ada");
  const bo = await system.person("bo");
  const cy = await system.person("cy");
  const repo = await system.repo(ada, "atlas", { private: true });
  await system.grant(repo, ada, bo.login, "push");
  const clone = join(tmp, "clone");
  mkdirSync(clone);
  git(["init", "-q", "-b", "main"], clone);
  writeFileSync(join(clone, "map.txt"), "here be dragons\n");
  git(["add", "."], clone);
  git(
    [
      "-c",
      "user.name=ada",
      "-c",
      "user.email=ada@example.com",
      "commit",
      "-qm",
      "The first map",
    ],
    clone,
  );
  git(["push", "-q", system.remote(repo, ada), "main"], clone);
  const tip = git(["rev-parse", "HEAD"], clone);
  const made = await fetch(`${system.base}/api/v3/repos/${repo}/issues`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${ada.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ title: "The coast is wrong", body: "By a mile." }),
  });
  assert(made.status === 201, `the issue: ${String(made.status)}`);
  const out = join(tmp, "atlas");

  await check(
    "export: a person's own token copies their private repository: git, issues and who has access",
    async () => {
      const r = data(ada, "export", repo, out);
      assert(r.code === 0, `exited ${String(r.code)}: ${r.said}`);
      const packs = globSync("objects/packs/**/@*.pack", { cwd: out });
      assert(packs.length > 0, "no pack in it");
      // git reads the packs as they are, with nothing of githost's.
      const bare = join(tmp, "bare.git");
      git(["init", "-q", "--bare", bare], tmp);
      packs.forEach((p, i) => {
        const to = join(bare, "objects/pack", `pack-${String(i)}.pack`);
        copyFileSync(join(out, p), to);
        git(["index-pack", to], bare);
      });
      assert(
        git(["show", `${tip}:map.txt`], bare) === "here be dragons",
        "the commit pushed isn't in its packs",
      );
      const issues = rowsOf(out, "issues");
      assert(
        issues.some((i) => i["title"] === "The coast is wrong"),
        `its issue isn't in it: ${JSON.stringify(issues)}`,
      );
      const grants = JSON.parse(
        readFileSync(join(out, "grants.json"), "utf8"),
      ) as { collaborators: { login: string; role: string }[] };
      assert(
        grants.collaborators.some((c) => c.login === bo.login),
        `who has access isn't in it: ${JSON.stringify(grants)}`,
      );
    },
  );

  await check(
    "export: verify says a copy is whole, and names a file changed since",
    async () => {
      const whole = data(ada, "verify", out);
      assert(whole.code === 0 && whole.said.includes("whole"), whole.said);
      appendFileSync(join(out, "tables/issues.jsonl"), "[]\n");
      const changed = data(ada, "verify", out);
      assert(
        changed.code === 1 && changed.said.includes("issues.jsonl has changed"),
        `exited ${String(changed.code)}: ${changed.said}`,
      );
    },
  );

  await check(
    "export: someone who can push but isn't an administrator, and a stranger, get none",
    async () => {
      for (const who of [bo, cy]) {
        const to = join(tmp, `not-${who.login}`);
        const r = data(who, "export", repo, to);
        assert(r.code === 1, `${who.login} exited ${String(r.code)}`);
        assert(/→ 40[34]/.test(r.said), `${who.login}: ${r.said}`);
        assert(
          !existsSync(join(to, "manifest.json")),
          `${who.login} got a manifest`,
        );
      }
    },
  );
}

let system: System | undefined;
try {
  system = await startSystem({
    tmp,
    port: await servePort(),
    token: "export",
  });
  await run(system);
} finally {
  await system?.stop();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failures === 0 ? "all passed" : `${String(failures)} failed`);
process.exit(failures === 0 ? 0 : 1);
