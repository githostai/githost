// The browsers a suite checks pages in, started for it and listening on loopback. The suites connect to the Chrome
// $PROGRAM_BROWSER names and the WebKit (Safari's engine) $PROGRAM_WEBKIT does, and skip those checks without them.
// Nothing named either on GitHub's machines, so sign-in, the boards' dragging and axe over every page went unchecked
// there under "passed" (2026-12-28, githost/githost#288).
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

/** Playwright's command line, at the version the suites connect with: another one's WebKit refuses them. */
const PLAYWRIGHT = join(
  dirname(
    createRequire(import.meta.url).resolve("playwright-core/package.json"),
  ),
  "cli.js",
);
const CHROMES = [
  "/opt/google/chrome/chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

export interface SuiteBrowser {
  /** What the suite's variable is set to. */
  endpoint: string;
  /** In a process group of its own: signal -pid to end all of it. */
  process: ChildProcess;
}

/** Starts a browser that prints its endpoint. Rejects, saying why, if it doesn't come up. */
function start(name: string, cmd: string, args: string[]) {
  const c = spawn(cmd, args, {
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  return new Promise<SuiteBrowser>((resolve, reject) => {
    let last = "";
    const fail = (why: string): void => {
      clearTimeout(late);
      try {
        process.kill(-c.pid!, "SIGKILL");
      } catch {}
      reject(new Error(last === "" ? why : `${why}: ${last}`));
    };
    const late = setTimeout(() => fail(`${name} didn't start in 60 s`), 60_000);
    c.on("error", (e) => fail(e.message));
    c.on("exit", (code, sig) =>
      fail(`${name} ended (${sig ?? `exit ${String(code)}`})`),
    );
    // Both read to the end: a full pipe would stop it.
    for (const out of [c.stdout, c.stderr])
      createInterface({ input: out }).on("line", (line) => {
        const endpoint = /(?:^|\s)(ws:\/\/\S+)$/.exec(line)?.[1];
        if (endpoint === undefined) {
          if (line.trim() !== "") last = line.trim();
          return;
        }
        clearTimeout(late);
        resolve({ endpoint, process: c });
      });
  });
}

/** The Chrome installed here, with its profile in `profile`, a folder the caller removes. */
export function startChrome(profile: string): Promise<SuiteBrowser> {
  const bin = CHROMES.find((p) => existsSync(p));
  if (bin === undefined)
    return Promise.reject(new Error("no Google Chrome is installed here"));
  return start("Chrome", bin, [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-dev-shm-usage",
    "about:blank",
  ]);
}

/** WebKit's install, once for all the suites that start side by side: two at a time would meet at apt's lock. */
let installed: Promise<void> | undefined;
const installWebkit = (): Promise<void> =>
  new Promise((resolve, reject) => {
    const c = spawn(
      process.execPath,
      [PLAYWRIGHT, "install", "--with-deps", "webkit"],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let said = "";
    c.stderr.on("data", (d: Buffer) => {
      said = (said + String(d)).slice(-400);
    });
    c.on("error", reject);
    c.on("close", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`WebKit didn't install: ${said.trim()}`)),
    );
  });

/**
 * Playwright's WebKit. `install` first fetches it and the libraries it needs, which takes half a minute and root: for a
 * machine that's thrown away.
 */
export async function startWebkit(install: boolean): Promise<SuiteBrowser> {
  if (install) await (installed ??= installWebkit());
  return start("WebKit", process.execPath, [
    PLAYWRIGHT,
    "launch-server",
    "--browser",
    "webkit",
  ]);
}
