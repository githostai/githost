// A Chrome for one suite, listening for DevTools on loopback. The suites that check pages in a browser connect to the one
// $PROGRAM_BROWSER names, and skip those checks without it. Nothing named one on GitHub's machines, so sign-in, the
// boards' dragging and axe over every page went unchecked there under "passed" (2026-12-28, githost/githost#288).
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";

const PLACES = [
  "/opt/google/chrome/chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

export interface Chrome {
  /** What $PROGRAM_BROWSER is set to. */
  endpoint: string;
  /** In a process group of its own: signal -pid to end all of it. */
  process: ChildProcess;
}

/** Starts one with its profile in `profile`, a folder the caller removes. Rejects, saying why, if it doesn't come up. */
export function startChrome(
  profile: string,
  bin: string | undefined = PLACES.find((p) => existsSync(p)),
): Promise<Chrome> {
  if (bin === undefined)
    return Promise.reject(new Error("no Google Chrome is installed here"));
  const c = spawn(
    bin,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-dev-shm-usage",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"], detached: true },
  );
  return new Promise((resolve, reject) => {
    let last = "";
    const fail = (why: string): void => {
      clearTimeout(late);
      try {
        process.kill(-c.pid!, "SIGKILL");
      } catch {}
      reject(new Error(last === "" ? why : `${why}: ${last}`));
    };
    const late = setTimeout(() => fail("Chrome didn't start in 60 s"), 60_000);
    c.on("error", (e) => fail(e.message));
    c.on("exit", (code, sig) =>
      fail(`Chrome ended (${sig ?? `exit ${String(code)}`})`),
    );
    // Read to the end: a full pipe would stop it.
    createInterface({ input: c.stderr }).on("line", (line) => {
      const endpoint = /^DevTools listening on (ws:\S+)/.exec(line)?.[1];
      if (endpoint === undefined) {
        if (line.trim() !== "") last = line;
        return;
      }
      clearTimeout(late);
      resolve({ endpoint, process: c });
    });
  });
}
