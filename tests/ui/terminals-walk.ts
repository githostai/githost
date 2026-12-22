// Every codespace's terminal on one page (program#474), used signed in on a served githost, at 390 and 1440, light and dark, on a made-up person and repository: mara
// makes ten codespaces in one press with agents let in, lands on the page of terminals, and finds the ones
// waiting for her sign-in to Claude first. The walk counts the page's subrequests from the serve's own timing
// line, so a page of ten makes as many as a page of one. Whether a machine comes up behind each is the
// engine's (GITHOST_AGENT_CONTAINERS=1 brings githostd up under Docker); the walk says what state each reached.
//
//   node tests/ui/terminals-walk.ts [<folder for the pictures>]
//
// With GITHOST_AGENT_CONTAINERS=1, GITHOST_AGENT_GITHOSTD (node scripts/agent-githostd.ts) and GITHOST_AGENT_IMAGE,
// each codespace comes up under Docker and the walk goes on: every terminal shows Claude's sign-in, the link
// opens with one press where it sits (window.open is caught, so nothing leaves this machine), and a made-up
// code pasted back reaches the terminal. Enter is never pressed, so no code is sent anywhere. The containers
// it made, and only those (Docker is shared), are removed at the end. COUNT=<n> makes fewer than ten.
// On Linux (away.ts) containers share the machine's network, so one door answers at a time: use COUNT=1 there,
// and ten on a Mac. The image carries its own githostd: docker build -f crates/githostd/Dockerfile
// -t githost-agent:walk . , then GITHOST_AGENT_IMAGE=githost-agent:walk and no GITHOST_AGENT_GITHOSTD.
//
// KEEP=1 keeps the serve up after the walk, until stopped, and writes its address and mara's session to
// <folder>/serve.json, for looking at the page in another browser. That file signs in as mara: keep it local.
import { execFileSync, spawn } from "node:child_process";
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
const TEN = Number(process.env.COUNT ?? "10");
const CONTAINERS = process.env.GITHOST_AGENT_CONTAINERS === "1";
const docker = (...args: string[]): string =>
  execFileSync("docker", args, { encoding: "utf8", stdio: "pipe" }).trim();
/** The agent containers running now: those there before the walk aren't its own. */
const containers = (): string[] =>
  CONTAINERS
    ? docker("ps", "-aq", "--filter", "name=githost-ac-")
        .split("\n")
        .filter((id) => id !== "")
    : [];
const before = new Set(containers());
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
/**
 * How many terminals show a sign-in link. A terminal out of view isn't painted, so each is brought into view
 * before it's read, as a person scrolling to it would; then the page goes back to its top.
 */
async function linksShown(p: Page): Promise<number> {
  let n = 0;
  for (const tile of await p.locator(".tt-tile").all()) {
    await tile.scrollIntoViewIfNeeded();
    await p.waitForTimeout(200);
    if (
      /https:\/\/\S/.test(
        await tile
          .locator(".xterm-rows")
          .innerText()
          .catch(() => ""),
      )
    )
      n++;
  }
  await p.evaluate(() => window.scrollTo(0, 0));
  return n;
}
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
      // One lands on its own page, as making one always does; several, on the page of their terminals.
      if (TEN === 1) {
        check(
          "making 1 for agents lands on its own page",
          /^\/codespaces\/[^/]+$/.test(at.pathname) &&
            at.pathname !== TERMINALS,
          at.pathname + at.search,
        );
        await p.goto(`${BASE}${TERMINALS}`, { waitUntil: "load" });
      } else
        check(
          `making ${String(TEN)} for agents lands on the terminals`,
          at.pathname === TERMINALS,
          at.pathname + at.search,
        );
      const tiles = await p.locator(".tt-tile, .tt-q-row").count();
      check(`all ${String(TEN)} are on it`, tiles === TEN, tiles);
      note(
        `their states: ${(await p.locator(".tt-tile [data-standing]").evaluateAll((ts) => ts.map((t) => t.getAttribute("data-standing") ?? "?"))).join(", ")}`,
      );
    } finally {
      await c.close();
    }
  });

  if (CONTAINERS)
    await step("each comes up", async () => {
      const c = await context(1440, "light");
      try {
        const p = await c.newPage();
        const until = Date.now() + 8 * 60_000;
        let states: string[] = [];
        // Loaded once: what it says of each moves on by itself.
        await p.goto(BASE + TERMINALS, { waitUntil: "load" });
        while (Date.now() < until) {
          states = await p
            .locator(".tt-tile [data-standing], .tt-q-row [data-standing]")
            .evaluateAll((ts) =>
              ts.map((t) => t.getAttribute("data-standing") ?? "quiet"),
            );
          if (states.length === TEN && states.every((s) => s === "sign_in"))
            break;
          await p.waitForTimeout(2_000);
        }
        note(`their states: ${states.join(", ")}`);
        check(
          `all ${String(TEN)} came up waiting for a sign-in`,
          states.length === TEN && states.every((s) => s === "sign_in"),
          states,
        );
      } finally {
        await c.close();
      }
    });

  if (CONTAINERS)
    await step("signing in from the page", async () => {
      const c = await context(1440, "light");
      // A link opened from a terminal is caught here: nothing is fetched from outside.
      await c.addInitScript(() => {
        const opened: string[] = [];
        Object.defineProperty(window, "opened", { value: opened });
        // What the terminals received, to say which link they were sent: kept in this page only.
        const received = new Map<string, string>();
        Object.defineProperty(window, "received", { value: received });
        const said: { url: string; at: number; frame: string }[] = [];
        Object.defineProperty(window, "said", { value: said });
        const Native = window.WebSocket;
        window.WebSocket = class extends Native {
          constructor(url: string | URL, protocols?: string | string[]) {
            super(url, protocols);
            const text = new TextDecoder();
            this.addEventListener("message", (e: MessageEvent<unknown>) => {
              const got =
                typeof e.data === "string"
                  ? e.data
                  : e.data instanceof ArrayBuffer
                    ? text.decode(e.data, { stream: true })
                    : "";
              received.set(this.url, (received.get(this.url) ?? "") + got);
              // What the machine says of its terminals (which was joined, and each one's title), in order.
              if (typeof e.data === "string")
                said.push({
                  url: this.url,
                  at: Math.round(performance.now()),
                  frame: e.data.slice(0, 600),
                });
            });
          }
        };
        window.open = (u?: string | URL) => {
          opened.push(String(u ?? ""));
          return null;
        };
      });
      try {
        const p = await open(c, TERMINALS);
        const opened0 = Date.now();
        const until = opened0 + 180_000;
        let linked = 0;
        while (Date.now() < until) {
          linked = await linksShown(p);
          if (linked === TEN) break;
          await p.waitForTimeout(3000);
        }
        note(
          `${String(linked)} links shown ${String(Math.round((Date.now() - opened0) / 1000))} s after the page opened`,
        );
        check(
          `each of the ${String(TEN)} terminals shows a sign-in link`,
          linked === TEN,
          linked,
        );
        // What a terminal without the link shows instead: lines that couldn't hold a link, and the foot under it.
        for (const tile of await p.locator(".tt-tile").all()) {
          const text = await tile
            .locator(".xterm-rows")
            .innerText()
            .catch(() => "");
          if (/https:\/\/\S/.test(text)) continue;
          const lines = text
            .split("\n")
            .map((l) => l.trim())
            .filter(
              (l) => l !== "" && !l.includes("http") && !/\S{40,}/.test(l),
            );
          const foot = await tile
            .locator(".mc-term-f")
            .innerText()
            .catch(() => "");
          const state = await tile
            .locator(".mc-term-state")
            .innerText({ timeout: 500 })
            .catch(() => "");
          const id = (await tile.getAttribute("id")) ?? "?";
          note(
            `${id} shows: ${JSON.stringify(lines.slice(-6))} says ${JSON.stringify(state)} foot ${JSON.stringify(foot)}`,
          );
          // Its sockets, what each joined and the terminals the machine listed: titles and ids, nothing typed.
          const frames = await p.evaluate((id) => {
            const r: unknown = Reflect.get(window, "said");
            if (!Array.isArray(r)) return [];
            return r
              .filter(
                (f: { url: string }) =>
                  new URL(f.url).searchParams.get("codespace") === id,
              )
              .map(
                (f: { url: string; at: number; frame: string }) =>
                  `${String(f.at)}ms join=${new URL(f.url).searchParams.get("terminal") ?? "first"} ${f.frame}`,
              );
          }, id);
          for (const f of frames) note(`  ${f}`);
        }
        // Press the link where it starts, in the first terminal.
        const first = p.locator(".tt-tile").first();
        const at = await first.locator(".xterm-rows").evaluate((el) => {
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
            const i = (n.textContent ?? "").indexOf("https://");
            if (i < 0) continue;
            const r = document.createRange();
            r.setStart(n, i);
            r.setEnd(n, i + 1);
            const box = r.getBoundingClientRect();
            return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
          }
          return null;
        });
        if (at === null) throw new Error("no link in the first terminal");
        await p.mouse.move(at.x, at.y);
        await p.waitForTimeout(300);
        await p.mouse.click(at.x, at.y);
        await p.waitForTimeout(500);
        const opened = await p.evaluate(() => {
          const o: unknown = Reflect.get(window, "opened");
          return Array.isArray(o) ? o.map(String) : [];
        });
        // The sign-in link as Claude Code sent it to the first terminal: marked (OSC 8), or else only printed.
        // Compared here, never printed: a sign-in link isn't for a log.
        const name = (await first.getAttribute("id")) ?? "";
        const sent = await p.evaluate((name) => {
          const r: unknown = Reflect.get(window, "received");
          let raw = "";
          if (r instanceof Map)
            for (const [url, data] of r)
              if (
                typeof url === "string" &&
                typeof data === "string" &&
                new URL(url).searchParams.get("codespace") === name
              )
                raw += data;
          // Escape and bell, as characters: a terminal's marks are made of them.
          const ESC = String.fromCharCode(27);
          const BEL = String.fromCharCode(7);
          const marked =
            new RegExp(
              `${ESC}\\]8;[^;]*;(https://claude\\.ai/[^${BEL}${ESC}]*)`,
            ).exec(raw)?.[1] ?? "";
          const plain = raw
            .replace(new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g"), "")
            .replace(new RegExp(`${ESC}\\][^${BEL}]*${BEL}`, "g"), "");
          return {
            link:
              marked !== ""
                ? marked
                : (/https:\/\/claude\.ai\/\S*/.exec(plain)?.[0] ?? ""),
            marked: marked !== "",
          };
        }, name);
        check(
          "one press on the link opens the whole of Claude's sign-in link, as Claude Code sent it",
          sent.link !== "" && opened.length === 1 && opened[0] === sent.link,
          {
            marked: sent.marked,
            sent: sent.link.length,
            opened: opened.map((u) => u.length),
          },
        );
        // A made-up code pasted back reaches the terminal, and nothing is sent: Enter isn't pressed.
        const MADE_UP = "made-up-code-for-a-walk";
        await first.locator(".xterm-helper-textarea").evaluate((t, text) => {
          const data = new DataTransfer();
          data.setData("text/plain", text);
          t.dispatchEvent(
            new ClipboardEvent("paste", {
              clipboardData: data,
              bubbles: true,
              cancelable: true,
            }),
          );
        }, MADE_UP);
        await p.waitForTimeout(1500);
        const shows = (await first.locator(".xterm-rows").innerText()).includes(
          MADE_UP,
        );
        check("a code pasted into the terminal reaches it", shows);
        // Ctrl+U clears what was pasted, so the prompt is left as it was.
        await first.locator(".xterm-helper-textarea").focus();
        await p.keyboard.press("Control+U");
      } finally {
        await c.close();
      }
    });

  // One terminal in a wide window and a narrow one: it's drawn at the size of the last that asked, and the wide
  // one takes its own back when its person turns to it.
  if (CONTAINERS)
    // Each try is one of the reader's 2,000 pages an hour (#749).
    await step("a terminal that can't connect", async () => {
      const c = await context(1440, "light");
      try {
        let tries = 0;
        await c.routeWebSocket(/\/-\/machine\/shell/, (ws) => {
          tries++;
          void ws.close({ code: 1011, reason: "dropped" });
        });
        const p = await open(c, TERMINALS);
        const tiles = await p.locator(".tt-tile").count();
        const see = async (hidden: boolean): Promise<void> => {
          await p.evaluate((is) => {
            Object.defineProperty(document, "hidden", {
              configurable: true,
              get: () => is,
            });
            Object.defineProperty(document, "visibilityState", {
              configurable: true,
              get: () => (is ? "hidden" : "visible"),
            });
            document.dispatchEvent(new Event("visibilitychange"));
          }, hidden);
        };
        await p.waitForTimeout(6000);
        const inView = tries;
        await see(true);
        await p.waitForTimeout(1000);
        const hidden = tries;
        await p.waitForTimeout(20_000);
        const after = tries;
        await see(false);
        await p.waitForTimeout(800);
        check(
          "a dropped terminal tries again in view, never in a hidden tab, and at once when it's looked at",
          tiles > 0 &&
            inView >= 2 * tiles &&
            after === hidden &&
            tries >= after + tiles,
          { tiles, inView, hidden, after, back: tries },
        );
      } finally {
        await c.close();
      }
    });
  if (CONTAINERS)
    await step("the hour's pages used up", async () => {
      for (const [w, scheme] of [
        [1440, "light"],
        [390, "dark"],
      ] as const) {
        const c = await context(w, scheme);
        try {
          const p = await open(c, TERMINALS);
          let asked = 0;
          await p.route("**" + TERMINALS, async (r) => {
            asked++;
            await r.fulfill({
              status: 429,
              headers: { "retry-after": "1200" },
              body: "Too many requests",
            });
          });
          const line = p.locator("[data-live-page] > .flash-attention");
          await line.waitFor({ timeout: 20_000 });
          const said = await line.innerText();
          const once = asked;
          await p.locator("h1").first().click();
          await p.waitForTimeout(8000);
          check(
            `refused at ${String(w)}: it says it isn't live, and waits as long as it's told`,
            once === 1 &&
              asked === 1 &&
              /isn't live just now.*by itself at \d/.test(said),
            { said, asked },
          );
          if (OUT !== "" && (await p.locator(".tt-tile").count()) > 0)
            writeFileSync(
              join(OUT, `refused-${String(w)}-${scheme}.png`),
              await frame(p, w, w < 500 ? 844 : 900),
            );
        } finally {
          await c.close();
        }
      }
    });
  if (CONTAINERS)
    await step("two windows on one terminal", async () => {
      const [wide, narrow] = [
        await context(1440, "light"),
        await context(390, "light"),
      ];
      try {
        // The columns each codespace's machine last said, on each window's page.
        for (const c of [wide, narrow])
          await c.addInitScript(() => {
            const Real = window.WebSocket;
            const said: Record<string, unknown> = {};
            Object.defineProperty(window, "columns", { value: said });
            window.WebSocket = class extends Real {
              constructor(url: string | URL, protocols?: string | string[]) {
                super(url, protocols);
                const on =
                  new URL(this.url).searchParams.get("codespace") ?? "";
                this.addEventListener("message", (e: MessageEvent<unknown>) => {
                  if (typeof e.data !== "string") return;
                  const size: unknown = Reflect.get(
                    Object(JSON.parse(e.data)),
                    "size",
                  );
                  if (Array.isArray(size)) said[on] = size[0];
                });
              }
            };
          });
        const cols = async (p: Page): Promise<number> =>
          Number(
            await p.evaluate(() => {
              const all: unknown = Reflect.get(window, "columns");
              const first = document.querySelector(".tt-tile")?.id ?? "";
              return String(Reflect.get(Object(all), first) ?? 0);
            }),
          );
        const until = async (
          p: Page,
          is: (n: number) => boolean,
        ): Promise<number> => {
          for (const end = Date.now() + 60_000; Date.now() < end;) {
            if (is(await cols(p))) break;
            await p.waitForTimeout(250);
          }
          return cols(p);
        };
        const w = await open(wide, TERMINALS);
        const first = await until(w, (n) => n > 0);
        const n = await open(narrow, TERMINALS);
        const small = await until(n, (c) => c > 0 && c < first);
        const drawn = await until(w, (c) => c === small);
        await w.locator(".tt-tile .xterm-screen").first().click();
        const back = await until(w, (c) => c === first);
        check(
          "a wide window drawn narrow by another takes its width back when it's pressed",
          small < first && drawn === small && back === first,
          { first, small, drawn, back },
        );
      } finally {
        await wide.close();
        await narrow.close();
      }
    });

  // Signed in, a codespace folds to its line and the page leads with those still waiting. The sign-in is a
  // stand-in: a made-up login in the container, with Anthropic's hosts unreachable so it's never checked
  // (as tests/system's walk of one's own codespace does). Then, as a person would, Ctrl-C at githost-runner's
  // prompt and run it again, from the page.
  const SIGNED = Math.min(2, TEN);
  if (CONTAINERS)
    await step("signed in, folded", async () => {
      const c = await context(1440, "light");
      try {
        const p = await open(c, TERMINALS);
        const signIn = JSON.stringify({
          claudeAiOauth: {
            accessToken: "made-up-access",
            refreshToken: "made-up-refresh",
            expiresAt: Date.now() + 8 * 3_600_000,
            scopes: ["user:inference", "user:profile"],
            subscriptionType: "max",
          },
        });
        const signed: string[] = [];
        for (const tile of (await p.locator(".tt-tile").all()).slice(
          0,
          SIGNED,
        )) {
          await tile.scrollIntoViewIfNeeded();
          // Once it shows the sign-in, Ctrl-C leaves that for a prompt, and the shell says which container it's in.
          const rows = async (): Promise<string> =>
            tile
              .locator(".xterm-rows")
              .innerText()
              .catch(() => "");
          const type = tile.locator(".xterm-helper-textarea");
          for (const end = Date.now() + 90_000; Date.now() < end;) {
            if ((await rows()).includes("Paste code here")) break;
            await p.waitForTimeout(1000);
          }
          await type.focus();
          await p.keyboard.press("Control+C");
          await p.waitForTimeout(1500);
          const mine = containers().filter((id) => !before.has(id));
          let host = mine.length === 1 ? (mine[0] ?? "") : "";
          if (host === "") await p.keyboard.type("hostname\n");
          for (
            const end = Date.now() + 30_000;
            host === "" && Date.now() < end;
          ) {
            host = /^([0-9a-f]{12})\s*$/m.exec(await rows())?.[1] ?? "";
            await p.waitForTimeout(500);
          }
          if (host === "" || before.has(host))
            throw new Error(
              "the terminal didn't name a container of this walk's",
            );
          docker(
            "exec",
            "-u",
            "root",
            host,
            "sh",
            "-c",
            "echo '127.0.0.1 api.anthropic.com platform.claude.com claude.ai console.anthropic.com statsig.anthropic.com' >> /etc/hosts",
          );
          docker(
            "exec",
            host,
            "sh",
            "-c",
            `mkdir -p ~/.claude && umask 077 && printf %s '${signIn}' > ~/.claude/.credentials.json`,
          );
          await type.focus();
          await p.keyboard.type("githost-runner\n");
          signed.push((await tile.getAttribute("id")) ?? "");
        }
        const until = Date.now() + 180_000;
        // On the page as it was opened, each says so where it is: nothing folds away under whoever's working there.
        const here = p.locator('.tt-tile [data-standing="standing_by"]');
        while (Date.now() < until && (await here.count()) < SIGNED)
          await p.waitForTimeout(1000);
        const kept = await p.locator(".tt-tile").count();
        check(
          `the ${String(SIGNED)} signed in say so where they are, without a reload`,
          (await here.count()) === SIGNED && kept === TEN,
          { say: await here.count(), tiles: kept },
        );
        let ready: string[] = [];
        let tiles = 0;
        while (Date.now() < until) {
          await p.goto(BASE + TERMINALS, { waitUntil: "load" });
          ready = await p
            .locator(".tt-q-row")
            .evaluateAll((rs) => rs.map((r) => r.id));
          tiles = await p.locator(".tt-tile").count();
          if (signed.every((n) => ready.includes(n))) break;
          await p.waitForTimeout(5000);
        }
        check(
          `opened again, the ${String(SIGNED)} signed in fold to their line, and the ${String(TEN - SIGNED)} still waiting lead`,
          signed.every((n) => ready.includes(n)) && tiles === TEN - SIGNED,
          { folded: ready.length, tiles },
        );
        const head = await p
          .locator(".tt-q-h")
          .first()
          .innerText()
          .catch(() => "");
        check(
          "their line says they're signed in and agents can work there",
          /signed in, and agents can work there/.test(head),
          head,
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
          // Until each terminal has joined and shows what it's waiting for: a reopened page joins each again.
          const shownAt = Date.now();
          if (CONTAINERS) {
            const live = await p.locator(".tt-tile").count();
            let linked = 0;
            while (Date.now() - shownAt < 90_000) {
              linked = await linksShown(p);
              if (linked === live) break;
              await p.waitForTimeout(1000);
            }
            note(
              `${String(w)} ${scheme}: ${String(linked)} of ${String(live)} links shown ${String(Math.round((Date.now() - shownAt) / 1000))} s after the page opened`,
            );
          } else await p.waitForTimeout(4000);
          const sw = await p.evaluate(
            () => document.documentElement.scrollWidth,
          );
          check(
            `terminals ${String(w)} ${scheme}: no sideways scroll`,
            sw <= w,
            sw,
          );
          // A sign-in link is never in a picture. The page is first set to the size the frame takes (a phone's
          // terminals follow its height), then a box is laid over each link's rows, over the screen rather than
          // in it, since the terminal redraws its rows whenever it likes.
          // A phone's picture is one screen of it, as a phone shows it: its terminals are a share of the
          // screen's height, so a page stretched to its length would draw them that tall.
          const most = w < 500 ? 844 : 3900;
          for (let i = 0; i < 2; i++) {
            const h = await p.evaluate(
              () => document.documentElement.scrollHeight,
            );
            await p.setViewportSize({
              width: w,
              height: Math.min(most, Math.max(700, h)),
            });
            await p.waitForTimeout(1500);
          }
          const covered = await p
            .locator(".xterm-screen")
            .evaluateAll((screens) => {
              let n = 0;
              let seen = 0;
              for (const screen of screens) {
                const r = screen.getBoundingClientRect();
                const inView = r.bottom > 0 && r.top < window.innerHeight;
                let links = 0;
                const rows = screen.querySelector(".xterm-rows");
                const term = screen.closest(".xterm");
                if (
                  !(rows instanceof HTMLElement) ||
                  !(term instanceof HTMLElement)
                )
                  continue;
                let inLink = false;
                for (const row of Array.from(rows.children)) {
                  if (!(row instanceof HTMLElement)) continue;
                  const text = row.textContent.trim();
                  const starts = text.includes("https://");
                  inLink =
                    starts || (inLink && text !== "" && !text.includes(" "));
                  if (!inLink) continue;
                  const box = document.createElement("div");
                  box.textContent = starts
                    ? "Claude's sign-in link, left out of pictures"
                    : "";
                  // Opaque, in the terminal's own surface: a box that lets the link through hides nothing.
                  box.style.cssText = `position:absolute;left:0;right:0;top:${String(row.offsetTop)}px;height:${String(row.offsetHeight)}px;background:var(--bg-inset);font:inherit;font-style:italic;opacity:1;z-index:10;color:var(--fg-muted)`;
                  screen.append(box);
                  links++;
                  // Each of the link's rows that's in view is counted, and covered only where the box is what's
                  // drawn on top of it, at the middle of what shows of it.
                  const at = row.getBoundingClientRect();
                  const from = Math.max(0, at.top);
                  const to = Math.min(window.innerHeight, at.bottom);
                  if (to <= from) continue;
                  seen++;
                  const top = document.elementFromPoint(
                    at.left + at.width / 2,
                    (from + to) / 2,
                  );
                  const solid =
                    /^rgba?\([^)]*\)$/.test(
                      getComputedStyle(box).backgroundColor,
                    ) &&
                    !/,\s*0(\.\d+)?\)$/.test(
                      getComputedStyle(box).backgroundColor,
                    );
                  if (top === box && solid) n++;
                }
                // One in view with no link drawn may draw it before the picture's taken: never safe.
                if (inView && links === 0) seen++;
              }
              return { n, seen };
            });
          // One row of a link not covered, or a terminal yet to draw its link, keeps the picture from being kept.
          const safe = !CONTAINERS || covered.n === covered.seen;
          check(
            `terminals ${String(w)} ${scheme}: every link left out of the picture`,
            safe,
            covered,
          );
          const png = await frame(p, w, most);
          if (OUT !== "" && safe)
            writeFileSync(
              join(OUT, `terminals-${String(w)}-${scheme}.png`),
              png,
            );
        } finally {
          await c.close();
        }
      });

  // Asleep, those still to be signed in to are a group of their own, first, with a press for just them.
  if (CONTAINERS)
    await step("asleep", async () => {
      const c = await context(1440, "light");
      try {
        const p = await open(c, TERMINALS);
        await p.evaluate(async () => {
          const f = new FormData();
          f.set("action", "stop");
          for (const e of document.querySelectorAll(".tt-tile, .tt-q-row"))
            f.append("name", e.id);
          await fetch("/codespaces", { method: "POST", body: f });
        });
        const heads = p.locator(".tt-q-h");
        for (const end = Date.now() + 120_000; Date.now() < end;) {
          await p.goto(BASE + TERMINALS, { waitUntil: "load" });
          const going = await p.locator('[data-standing="stopping"]').count();
          if (going === 0 && (await p.locator(".tt-tile").count()) === 0) break;
          await p.waitForTimeout(3000);
        }
        const said = await heads.allInnerTexts();
        const toSign = TEN - SIGNED;
        check(
          "asleep, those to sign in to come first and apart from those that are done",
          toSign === 0
            ? said.length === 1 && !(said[0] ?? "").includes("signed in")
            : said.length === 2 && (said[0] ?? "").includes("signed in"),
          said,
        );
        const pressed = await p
          .locator(".tt-quiet")
          .first()
          .locator(".tt-q-head input[name=name]")
          .count();
        check(
          "its button wakes just those",
          pressed ===
            (toSign > 1 ? toSign : toSign === 1 || TEN === 1 ? 0 : TEN),
          pressed,
        );
      } finally {
        await c.close();
      }
    });
  if (CONTAINERS && OUT !== "")
    for (const w of [390, 1440])
      for (const scheme of ["light", "dark"] as const)
        await step(`asleep ${String(w)} ${scheme}`, async () => {
          const c = await context(w, scheme);
          try {
            const p = await open(c, TERMINALS);
            await p.waitForTimeout(500);
            const live = await p.locator(".xterm-screen").count();
            check(
              `asleep ${String(w)} ${scheme}: no terminal shows`,
              live === 0,
            );
            if (live === 0)
              writeFileSync(
                join(OUT, `asleep-${String(w)}-${scheme}.png`),
                await frame(p, w, w < 500 ? 844 : 900),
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
  // Only the containers this walk made: others on this Docker are someone else's.
  for (const id of containers().filter((id) => !before.has(id)))
    try {
      docker("rm", "-f", "-v", id);
    } catch (e) {
      console.log(
        `     couldn't remove container ${id}: ${String(e).slice(0, 200)}`,
      );
    }
}
console.log(bad === 0 ? "\nall ok" : `\n${String(bad)} failed`);
process.exit(bad === 0 ? 0 : 1);
