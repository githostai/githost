// Use the mods bot, Starts agents here, a job's writes and mentions that wake, for real, on a seeded
// demo (scripts/demo-team.ts), then roll back to ROLLBACK_TO and forward again over the same state.
// Prints what each step answered, and exits 1 so its log is kept.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "../..");
const work = mkdtempSync(join(tmpdir(), "try-mods-"));
// Outside the checkout, so a rollback past it keeps it.
const USE = join(work, "use-mods.ts");
copyFileSync(join(import.meta.dirname, "use-mods.ts"), USE);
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
/** `use`, again until what it prints matches `ok` (the engine starts after the web does). */
const until = async (ok: RegExp, ...a: string[]): Promise<void> => {
  for (let i = 0; i < 12; i++) {
    if (ok.test(use(...a))) return;
    await new Promise((d) => setTimeout(d, 5000));
  }
};
const use = (...a: string[]): string => {
  console.log(`\n### ${a.join(" ")} (AGENT=${env.AGENT ?? ""})`);
  const r = spawnSync(process.execPath, [USE, ...a], {
    cwd: root,
    env: { ...env, BASE, SEED: join(work, "seed.json") },
    encoding: "utf8",
  });
  console.log(r.stdout.slice(0, 6000), r.stderr.slice(0, 2000));
  return r.stdout;
};
let shot = 0;
/** The page as mara sees it in Chrome: the text around `words`, the bot's link, and shots in .web-logs/shots. */
const page = async (
  path: string,
  words: RegExp[],
  name: string,
): Promise<void> => {
  console.log(`\n### page ${path}`);
  const { session } = JSON.parse(
    readFileSync(join(work, "seed.json"), "utf8"),
  ) as { session: string };
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ channel: "chrome" });
  const out = join(root, ".web-logs", "shots");
  mkdirSync(out, { recursive: true });
  try {
    for (const colorScheme of ["light", "dark"] as const)
      for (const width of [1440, 390]) {
        const c = await browser.newContext({
          viewport: { width, height: 1000 },
          colorScheme,
        });
        await c.addCookies([
          { name: "githost_session", value: session, url: BASE },
        ]);
        const p = await c.newPage();
        await p.goto(BASE + path, { waitUntil: "networkidle" });
        await p.waitForTimeout(2000);
        shot += 1;
        await p.screenshot({
          path: join(
            out,
            `${String(shot).padStart(2, "0")}-${name}-${colorScheme}-${String(width)}.png`,
          ),
          fullPage: true,
        });
        if (colorScheme !== "light" || width !== 1440) {
          await c.close();
          continue;
        }
        const text = await p.locator("body").innerText();
        for (const w of words) {
          const at = text.search(w);
          console.log(
            `  ${w}: ${at < 0 ? "absent" : text.slice(Math.max(0, at - 200), at + 500).replace(/\s+/g, " ")}`,
          );
        }
        const bot = p.locator('a[href*="githost-mods"]');
        for (let k = 0; k < Math.min(3, await bot.count()); k++)
          console.log(
            `  bot link: ${(await bot.nth(k).evaluate((e) => e.outerHTML)).slice(0, 500)}`,
          );
        await c.close();
      }
  } catch (error) {
    console.log("  page failed:", error);
  } finally {
    await browser.close();
  }
};
/** The newest issue's number in harbor/host. */
const newest = (): string => {
  const r = spawnSync(
    process.execPath,
    [
      USE,
      "get",
      "/api/v3/repos/harbor/host/issues?state=all&sort=created&direction=desc&per_page=1",
    ],
    {
      cwd: root,
      env: { ...env, BASE, SEED: join(work, "seed.json") },
      encoding: "utf8",
    },
  );
  return /"number": (\d+)/.exec(r.stdout)?.[1] ?? "1";
};
const sleep = (s: number) => new Promise((d) => setTimeout(d, s * 1000));

try {
  await up();
  env.AGENT = process.env.AGENT ?? "harbor/bounds-audit";
  await until(/^200 /m, "get", "/api/v3/repos/harbor/host/contents/README.md");
  await until(/^land 20[01]/m, "land");
  use("label");
  await sleep(20);
  use("look", "3");
  use("get", "/api/v3/repos/harbor/host/issues?per_page=3");
  await page(`/harbor/host/issues/${newest()}`, [/githost-mods/], "comment");
  use("run", "1.5");
  await sleep(10);
  use("refuse");
  await page(
    "/harbor/host",
    [/Starts agents here/, /githost-mods/],
    "overview",
  );
  // A job's comment that mentions a sleeping agent, then a mod's comment and notice.
  // A register.ts from someone without write runs only once someone with write merges it.
  {
    // nell: a person mara (the admin) makes and hands a sign-in link, as an operator does.
    const seed = JSON.parse(readFileSync(join(work, "seed.json"), "utf8")) as {
      token: string;
      session: string;
    };
    const as = (bearer: string, method: string, path: string, body: unknown) =>
      fetch(BASE + path, {
        method,
        headers: {
          authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }).then(async (r) => ({
        status: r.status,
        json: (await r.json().catch(() => ({}))) as Record<string, unknown>,
      }));
    const made = await as(seed.token, "POST", "/api/v3/admin/users", {
      login: "nell",
    });
    const link = await as(seed.session, "POST", "/api/admin/signin/links", {
      login: "nell",
    });
    console.log("nell made", made.status, "link", link.status);
    const { signInByLink } = await import("../../tests/signin/claim.ts");
    try {
      env.NELL = (
        await signInByLink(BASE, String(link.json.url), "nell", "nell")
      ).token;
    } catch (error) {
      console.log("nell's sign-in failed:", error);
    }
    console.log("nell signed in:", (env.NELL ?? "") !== "");
  }
  use("fork");
  await sleep(10);
  use("issue", "fork");
  await sleep(20);
  use("look", "1");
  use("merge");
  await sleep(10);
  use("issue", "fork");
  await sleep(20);
  use("look", "1");
  use("get", "/api/v3/repos/harbor/host/push-hooks?per_page=3");
  // Off and on again: a second labeled event, a second comment.
  use("relabel");
  await sleep(20);
  use("look", "1");
  use("get", "/api/v3/repos/harbor/host/push-hooks?per_page=3");
  // A start refused: whoever put the file in place couldn't start the agent by hand.
  use("limited-land");
  use("label");
  await sleep(20);
  use("look", "1");
  use("run", "0");
  await until(/^put \S+ 20[01]/m, "workflow");
  use("issue", "job");
  await sleep(90);
  use("look", "1");
  use("get", "/api/v3/repos/harbor/host/actions/runs?per_page=3");
  use("run", "0");
  use("get", "/api/v3/users/harbor/bounds-audit/sessions?per_page=2");
  await until(/^put \S+ 20[01]/m, "mod-mention");
  use("issue", "mod");
  // The mention alone first, so its wake is its own.
  await sleep(30);
  use("run", "0");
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
      spawnSync("git", ["fetch", "-q", "--depth=1", "origin", at], {
        cwd: root,
        stdio: "inherit",
      });
      spawnSync("git", ["checkout", "-q", "--detach", at], {
        cwd: root,
        stdio: "inherit",
      });
      spawnSync("pnpm", ["install", "--frozen-lockfile"], {
        cwd: root,
        stdio: "inherit",
      });
      spawnSync("pnpm", ["build"], { cwd: root, stdio: "inherit" });
      console.log(
        "### at",
        spawnSync("git", ["log", "--oneline", "-1"], {
          cwd: root,
          encoding: "utf8",
        }).stdout,
      );
      await up();
      await until(
        /^200 /m,
        "get",
        "/api/v3/repos/harbor/host/contents/README.md",
      );
      use("get", "/api/v3/repos/harbor/host/issues?state=all&per_page=6");
      use("get", "/api/v3/repos/harbor/host/push-hooks?per_page=4");
      use("issue", "mod");
      await sleep(30);
      use("look", "2");
      use("run", "0");
      await page(
        `/harbor/host/issues/${newest()}`,
        [/githost-mods/],
        `${what}-comment`,
      );
      await page(
        "/harbor/host",
        [/Starts agents here/, /githost-mods/],
        `${what}-overview`,
      );
    }
  }
} catch (error) {
  console.log("try-mods failed:", error);
} finally {
  await down().catch(() => {});
}
process.exit(1);
