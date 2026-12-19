// Use the mods bot, Starts agents here, a job's writes and mentions that wake, for real, on a seeded
// demo (scripts/demo-team.ts), then roll back to ROLLBACK_TO and forward again over the same state.
// Prints what each step answered, and exits 1 so its log is kept.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "../..");
const work = mkdtempSync(join(tmpdir(), "try-mods-"));
const PORT = "8851";
const BASE = `http://127.0.0.1:${PORT}`;
const env = {
  ...process.env,
  PORT,
  ASTRO_TELEMETRY_DISABLED: "1",
  GITHOST_RUNNER_ALLOW_UNISOLATED: "1",
};
let demo: ChildProcess | undefined;

async function up(): Promise<void> {
  demo = spawn(process.execPath, ["scripts/demo-team.ts", work], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "inherit"],
  });
  demo.stdout?.on("data", () => {});
  for (let i = 0; i < 900; i++) {
    if (existsSync(join(work, "seed.json"))) {
      const r = await fetch(BASE + "/api/v3/meta").catch(() => null);
      if (r?.ok) return;
    }
    await new Promise((d) => setTimeout(d, 2000));
  }
  throw new Error("the demo never came up");
}
async function down(): Promise<void> {
  const gone = new Promise((d) => demo?.on("exit", d));
  demo?.kill("SIGTERM");
  await gone;
}
const use = (...a: string[]): void => {
  console.log(`\n### ${a.join(" ")} (AGENT=${env.AGENT ?? ""})`);
  const r = spawnSync(process.execPath, ["scripts/try/use-mods.ts", ...a], {
    cwd: root,
    env: { ...env, BASE, SEED: join(work, "seed.json") },
    encoding: "utf8",
  });
  console.log(r.stdout.slice(0, 6000), r.stderr.slice(0, 2000));
};
const page = async (path: string, words: RegExp[]): Promise<void> => {
  const { session } = (
    await import(join(work, "seed.json"), { with: { type: "json" } })
  ).default as { session: string };
  const r = await fetch(BASE + path, {
    headers: { cookie: `githost_session=${session}` },
  });
  const html = await r.text();
  console.log(`\n### page ${path}: ${r.status}`);
  for (const w of words) {
    const at = html.search(w);
    console.log(
      `  ${w}: ${at < 0 ? "absent" : html.slice(Math.max(0, at - 300), at + 500).replace(/\s+/g, " ")}`,
    );
  }
};
const sleep = (s: number) => new Promise((d) => setTimeout(d, s * 1000));

try {
  await up();
  env.AGENT = process.env.AGENT ?? "harbor/bounds-audit";
  use("land");
  use("label");
  await sleep(20);
  use("look", "3");
  use("get", "/api/v3/repos/harbor/host/issues?per_page=3");
  use("run", "1.5");
  await sleep(10);
  use("refuse");
  await page("/harbor/host", [/Starts agents here/, /githost-mods/]);
  // A job's comment that mentions a sleeping agent, then a mod's comment and notice.
  use("workflow");
  use("issue", "job");
  await sleep(90);
  use("look", "1");
  use("run", "0");
  use("mod-mention");
  use("issue", "mod");
  use("issue", "tell");
  await sleep(30);
  use("look", "2");
  use("run", "0");
  use("get", "/api/v3/repos/harbor/host/push-hooks?per_page=8");
  // Roll back and forward over the same state.
  const to = process.env.ROLLBACK_TO;
  if (to !== undefined) {
    const head = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).stdout.trim();
    for (const [what, at] of [
      ["back", to],
      ["forward", head],
    ] as const) {
      await down();
      console.log(`\n### rolling ${what} to ${at}`);
      spawnSync("git", ["checkout", "-q", "--detach", at], {
        cwd: root,
        stdio: "inherit",
      });
      spawnSync("pnpm", ["build"], { cwd: root, stdio: "inherit" });
      await up();
      use("get", "/api/v3/repos/harbor/host/issues?state=all&per_page=6");
      use("get", "/api/v3/repos/harbor/host/push-hooks?per_page=4");
      use("label");
      await sleep(30);
      use("look", "3");
      await page("/harbor/host", [/Starts agents here/, /githost-mods/]);
    }
  }
} catch (error) {
  console.log("try-mods failed:", error);
} finally {
  await down().catch(() => {});
}
process.exit(1);
