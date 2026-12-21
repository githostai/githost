// Every codespace's terminal on one page (program#474), used signed in on a served githost with codespaces
// open (PEOPLES_CODESPACES=open), at 390 and 1440, light and dark, on a made-up person and repository: mara
// makes ten codespaces in one press with agents let in, lands on the page of terminals, and finds the ones
// waiting for her sign-in to Claude first. The walk counts the page's subrequests from the serve's own timing
// line, so a page of ten makes as many as a page of one. Whether a machine comes up behind each is the
// engine's (GITHOST_AGENT_CONTAINERS=1 brings githostd up under Docker); the walk says what state each reached.
//
//   node tests/ui/terminals-walk.ts [<folder for the pictures>]
//
// KEEP=1 keeps the serve up after the walk, until stopped, and writes its address and mara's session to
// <folder>/serve.json, for looking at the page in another browser. That file signs in as mara: keep it local.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { chrome } from "./chrome.ts";
import { frame } from "./frame.ts";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const OUT = process.argv[2] ?? "";
if (OUT !== "") mkdirSync(OUT, { recursive: true });
const KEEP = process.env.KEEP === "1";
const TEN = 10;
const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, ["mara"]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: ROOT,
  env: {
    ...process.env,
    ...idp.env,
    PORT: new URL(BASE).port,
    ACCEPTANCE_TOKEN: "t" + code,
    ADMIN_CLAIM: code,
    PEOPLES_CODESPACES: "open",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const errs: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => errs.push(l));

/** The serve's timing line for each page it rendered: its route and how many calls it made. */
interface Timing {
  readonly route: string;
  readonly status: number;
  readonly calls: readonly unknown[];
}
const timings: Timing[] = [];
const isTiming = (v: unknown): v is Timing =>
  typeof v === "object" &&
  v !== null &&
  "route" in v &&
  typeof v.route === "string" &&
  "calls" in v &&
  Array.isArray(v.calls);
const ready = await new Promise<boolean>((done) => {
  createInterface({ input: serve.stdout }).on("line", (l) => {
    if (l.includes("ready")) done(true);
    const at = l.indexOf('{"timing":"page"');
    if (at < 0) return;
    try {
      const t: unknown = JSON.parse(l.slice(at));
      if (isTiming(t)) timings.push(t);
    } catch {
      // A line cut short isn't a timing to count.
    }
  });
  serve.on("exit", () => done(false));
});

let bad = 0;
const check = (what: string, ok: boolean, saw?: unknown): void => {
  if (!ok) bad++;
  console.log(
    `${ok ? "ok   " : "FAIL "}${what}${saw === undefined ? "" : `  ${JSON.stringify(saw)}`}`,
  );
};
const note = (what: string): void => console.log(`     ${what}`);
async function step(what: string, f: () => Promise<void>): Promise<void> {
  try {
    await f();
  } catch (e) {
    check(`${what} (stopped)`, false, String(e).slice(0, 700));
  }
}
async function api(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<void> {
  const r = await fetch(BASE + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? null : JSON.stringify(body),
  });
  if (!r.ok)
    throw new Error(
      `${method} ${path} ${String(r.status)} ${(await r.text()).slice(0, 300)}`,
    );
}
/** The calls the newest render of `route` made, as the serve counted them. */
const callsOf = (route: string): number | undefined =>
  timings.findLast((t) => t.route === route)?.calls.length;

const TERMINALS = "/codespaces/terminals";
let browser: Browser | undefined;
try {
  if (!ready)
    throw new Error("serve didn't start: " + errs.slice(-30).join("\n"));
  const mara = await claimFirstAdminSession(BASE, code, "mara");
  await api("POST", "/api/v3/user/repos", mara.token, {
    name: "harbor",
    description: "Berths, cranes and tugs: booking for one small harbor",
  });
  await api("PUT", "/api/v3/repos/mara/harbor/contents/README.md", mara.token, {
    message: "Start",
    content: Buffer.from(
      "# harbor\n\nBooking for one small harbor.\n",
    ).toString("base64"),
  });

  browser = await chrome();
  const context = async (
    width: number,
    scheme: "light" | "dark",
  ): Promise<BrowserContext> => {
    const c = await browser!.newContext({
      viewport: { width, height: 900 },
      colorScheme: scheme,
      isMobile: width < 500,
      hasTouch: width < 500,
    });
    await c.addCookies([
      { name: "githost_session", value: mara.session, url: BASE },
    ]);
    c.setDefaultTimeout(20_000);
    return c;
  };
  const open = async (c: BrowserContext, path: string): Promise<Page> => {
    const page = await c.newPage();
    page.on("pageerror", (e) =>
      check(`no script error at ${path}`, false, e.message),
    );
    const r = await page.goto(BASE + path, { waitUntil: "load" });
    check(`${path} answers 200`, r?.status() === 200, r?.status());
    return page;
  };

  // An empty page first: it says what a codespace is and offers one, and costs what a full one does.
  await step("none yet", async () => {
    const c = await context(1440, "light");
    try {
      const p = await open(c, TERMINALS);
      check(
        "with none, the page offers a new codespace",
        (await p.locator("main").innerText()).includes("No codespaces yet"),
      );
      note(`calls with none: ${String(callsOf(TERMINALS))}`);
    } finally {
      await c.close();
    }
  });

  await step(`making ${String(TEN)} with agents let in`, async () => {
    const c = await context(1440, "light");
    try {
      const p = await open(c, "/codespaces/new?repo=mara/harbor");
      await p.fill("[name=count]", String(TEN));
      const standingBy = p.locator("[name=standingBy]");
      if ((await standingBy.count()) > 0) await standingBy.check();
      await Promise.all([
        p.waitForNavigation({ waitUntil: "load" }),
        p.click("form[data-cn] button[type=submit]"),
      ]);
      const at = new URL(p.url());
      check(
        `making ${String(TEN)} for agents lands on the terminals`,
        at.pathname === TERMINALS,
        at.pathname + at.search,
      );
      const tiles = await p.locator(".tt-tile").count();
      check(`all ${String(TEN)} have a tile`, tiles === TEN, tiles);
      note(
        `their states: ${(await p.locator(".tt-tile").evaluateAll((ts) => ts.map((t) => t.getAttribute("data-standing") ?? "?"))).join(", ")}`,
      );
    } finally {
      await c.close();
    }
  });

  // The page's own calls don't grow with how many: as many for ten as for none.
  await step("subrequests", async () => {
    const c = await context(1440, "light");
    try {
      await open(c, TERMINALS);
      const n = callsOf(TERMINALS);
      check(
        `the page of ${String(TEN)} makes at most 5 calls`,
        n !== undefined && n <= 5,
        n,
      );
    } finally {
      await c.close();
    }
  });

  for (const w of [390, 1440])
    for (const scheme of ["light", "dark"] as const)
      await step(`terminals ${String(w)} ${scheme}`, async () => {
        const c = await context(w, scheme);
        try {
          const p = await open(c, TERMINALS);
          // Long enough for each terminal to join, or to say why it can't.
          await p.waitForTimeout(4000);
          const sw = await p.evaluate(
            () => document.documentElement.scrollWidth,
          );
          check(
            `terminals ${String(w)} ${scheme}: no sideways scroll`,
            sw <= w,
            sw,
          );
          const png = await frame(p, w, 3900);
          if (OUT !== "")
            writeFileSync(
              join(OUT, `terminals-${String(w)}-${scheme}.png`),
              png,
            );
        } finally {
          await c.close();
        }
      });

  if (KEEP && OUT !== "") {
    writeFileSync(
      join(OUT, "serve.json"),
      JSON.stringify({ base: BASE, session: mara.session }),
    );
    note(`serving at ${BASE} until stopped; ${join(OUT, "serve.json")}`);
    await new Promise<void>((done) => {
      process.once("SIGINT", () => done());
      process.once("SIGTERM", () => done());
    });
  }
} finally {
  await browser?.close();
  serve.kill("SIGTERM");
}
console.log(bad === 0 ? "\nall ok" : `\n${String(bad)} failed`);
process.exit(bad === 0 ? 0 : 1);
