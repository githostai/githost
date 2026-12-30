// `node scripts/live.ts [--stand-in <login> | --test-account] [--slow] [--webkit] <walk.ts>...`: runs a walk, signed in, on a deployed githost. It's
// scripts/look.ts's --walk for the real thing: look.ts seeds a githost of its own with a made-up team, and is the one
// to use whenever that will do.
//
//   export default async function walk({ page, base, step, check, shot }: LiveWalk) {
//     step("opens the keys");
//     await page.goto(`${base}/settings/keys`);
//     check("it has a heading", (await page.locator("h1").count()) === 1);
//     await shot("keys", true);
//   }
//
// - GITHOST_WALK_TOKEN is a full token: the account's to walk as or, with --stand-in, a site administrator's, which
//   makes one for that test account (docs/api/auth.md, "A stand-in"), a day long, and ends that one alone. Set it
//   in the command that runs this, from wherever you keep it, never as words typed into it.
// - With --test-account, the token is a test account's own, made for walks: nobody reads what's waiting for it, so the
//   walk may open its Home as a stand-in's does. Never say it of an account somebody uses. The token isn't ended.
// - GITHOST_WALK_ORIGIN is the githost, https://githost.ai unless you say.
// - LIVE_NAME names a stand-in's sign-in, "live walk" unless you say. Pages show it beside what the walk writes, as in
//   'via "live walk 7ecae549b957"', so give one that tells a reader nothing, such as "phone".
// - LOOK_OUT=<folder> is where pictures go, as PNG; without it, a new folder, named at the end.
// - With --slow, a walk can slow its own browser's connection to githost, as a train's is: `slow(700)` adds 700 ms each
//   way from then on, and `slow(0)` takes it off (scripts/slow-line.ts).
// - With --webkit it's Safari's engine, on a stand-in or a test account only, since what keeps somebody's unread things unread needs Chrome.
//   Press with `locator.tap()`: where $PROGRAM_WEBKIT says it starts, a mouse press can land off the page.
// - A walk that uses only `page`, `context`, `base`, `shot` and `check` runs under look.ts too.
//
// What it does so that each walk needn't:
// - It signs in once for all the walks, starting on /robots.txt, and never on Home, which would mark things as seen.
// - It signs out and checks that it did, whatever happens to the walk or to this script (scripts/live-end.ts).
// - A failure prints the step, the page's path and status, the kind of error and the walk's line, and never the error's
//   own words, since Playwright's and fetch's quote the request. What a walk prints itself is masked, but a picture isn't.
// - It goes through the machine's proxy by itself.
// - On somebody's own account, it won't open the pages that mark things as seen for them (SEEN), through a redirect
//   either, and `api` won't read what's waiting for them. It doesn't see `page.request` or `context.request`.
// - One gap: killed in the second between signing in and reading the browser's cookie, it leaves that browser signed in.
//   A test account's ends with its token. On somebody's own account, look at Settings › Sign-in methods.
//
// Read "Walking a deployed githost" in docs/contributing/checking-pages.md first: it says what's not yours to touch.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { setGlobalProxyFromEnv } from "node:http";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type Browser,
  type BrowserContext,
  chromium,
  type Page,
  webkit,
} from "playwright-core";
import { env } from "./env.ts";
import type { Opened } from "./live-end.ts";
import {
  failure,
  hide,
  hideProxies,
  linesIn,
  maskOutput,
} from "./live-secrets.ts";
import type { Walk } from "./look.ts";
import { type SlowLine, slowLine } from "./slow-line.ts";

/** What githost's REST API answered a walk. */
interface Answer {
  readonly status: number;
  readonly body: unknown;
  readonly next?: string | undefined;
}

/** What a walk works with. */
export interface LiveWalk extends Pick<
  Walk,
  "page" | "context" | "base" | "shot" | "check"
> {
  /** What the walk is doing now, which is how a failure is told. */
  step: (what: string) => void;
  /**
   * githost's REST API as the account being walked, and its GraphQL at `/graphql`. Answers whatever the
   * status; `body` is undefined if it isn't JSON, and the text of a page of JSON lines (a transcript's), with `next`
   * the path of the page after it.
   */
  api: (method: string, path: string, body?: unknown) => Promise<Answer>;
  /** Everything between the browser and githost takes `each` ms longer each way, and up to `uneven` more. Needs --slow. */
  slow: SlowLine["slow"];
}

/** Pages that mark things as seen for whoever is signed in, or show them their own unread things. */
export const SEEN =
  /^\/(?:$|notifications(?:\/|$)|changelog(?:\/|$)|issues(?:\/|$)|user\/ready(?:\/|$))/;

/** The same over the REST API: what's waiting for whoever's token it is. */
const THEIRS = /^\/(?:notifications|user\/(?:notices|ready))(?:[/?]|$)/;

const SESSION = /^(?:__Host-)?githost_session$/;
/** The longest one walk may take, unless its `minutes` says it needs longer, or LIVE_MINUTES says otherwise for all. */
const WALK_MS = 10 * 60_000;
/** The longest one picture may take. One that took longer never came at all (githost#1206). Its test asks for less. */
const PICTURE_MS = Number(env("LIVE_PICTURE_SECONDS") ?? 60) * 1_000;
/** How long a walk that ran out of time has to take away what it made. */
const AWAY_MS = 90_000;
/** A page unanswered for this long is said with how far the browser got: one left sooner was only gone on from. */
const UNANSWERED_MS = 8_000;

/** A failure whose words are ours, and safe to print. */
class Said extends Error {}
const words = (error: unknown, file?: string): string =>
  error instanceof Said ? error.message : failure(error, file);

const wait = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

// tests/ui has its own config, with the DOM lib: imported by a name tsc doesn't follow, as scripts/look.ts does.
interface Capture {
  capture: (page: Page, opts?: { full?: boolean }) => Promise<Buffer>;
}
const captureModule = "../tests/ui/capture.ts";

let bad = 0;
const check: LiveWalk["check"] = (what, ok, saw) => {
  if (!ok) bad++;
  console.log(
    `${ok ? "ok  " : "FAIL"} ${what}${saw === undefined ? "" : `  ${JSON.stringify(saw)}`}`,
  );
};

/** scripts/live-end.ts beside this, in a process group of its own, so that what kills this one leaves it. */
function ender(origin: string): {
  opened: (what: Opened) => void;
  end: () => Promise<boolean>;
} {
  const child = spawn(
    process.execPath,
    [join(import.meta.dirname, "live-end.ts"), origin],
    { detached: true, stdio: ["pipe", "inherit", "inherit"] },
  );
  const done = new Promise<boolean>((ended) => {
    child.on("error", () => {
      ended(false);
    });
    child.on("exit", (code) => {
      ended(code === 0);
    });
  });
  child.stdin.on("error", () => undefined);
  return {
    opened: (what) => {
      child.stdin.write(`${JSON.stringify(what)}\n`);
    },
    end: () => {
      child.stdin.end();
      return done;
    },
  };
}

async function main(): Promise<void> {
  const walks: string[] = [];
  let standIn: string | undefined;
  let testAccount = false;
  let slowed = false;
  let safari = false;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--stand-in") standIn = args[++i];
    else if (a === "--test-account") testAccount = true;
    else if (a === "--slow") slowed = true;
    else if (a === "--webkit") safari = true;
    else if (a.startsWith("--")) throw new Said(`no such option: ${a}`);
    else walks.push(a);
  }
  const given = env("GITHOST_WALK_TOKEN");
  // A walk has no use for it, and neither does anything a walk starts.
  delete process.env["GITHOST_WALK_TOKEN"];
  hide(given);
  if (walks.length === 0)
    throw new Said(
      "usage: node scripts/live.ts [--stand-in login | --test-account] [--slow] [--webkit] <walk.ts>...",
    );
  if (given === undefined) throw new Said("GITHOST_WALK_TOKEN isn't set");
  /** Somebody's own account, whose unread things are theirs. */
  const theirs = standIn === undefined && !testAccount;
  if (safari && theirs)
    throw new Said(
      "--webkit walks as a stand-in or a test account: give --stand-in or --test-account too",
    );
  const origin = new URL(env("GITHOST_WALK_ORIGIN") ?? "https://githost.ai")
    .origin;

  const { opened, end } = ender(origin);
  let ending: Promise<boolean> | undefined;
  /** Once, however many ways this comes to its end. */
  const finish = (): Promise<boolean> => (ending ??= end());
  const stopped = (why: string): void => {
    check(why, false);
    void finish().then(() => process.exit(1));
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => {
      stopped(`stopped by ${signal}`);
    });
  process.on("uncaughtException", (e) => {
    stopped(`something nobody awaited failed: ${words(e)}`);
  });

  let browser: Browser | undefined;
  let line: SlowLine | undefined;
  try {
    const call = async (
      token: string,
      method: string,
      path: string,
      body?: unknown,
    ): Promise<Answer> => {
      // GraphQL has an address of its own, beside REST's.
      const at = path === "/graphql" ? "/api/graphql" : `/api/v3${path}`;
      const r = await fetch(`${origin}${at}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(60_000),
      });
      const text = await r.text();
      if (r.headers.get("content-type")?.includes("ndjson") === true) {
        const link = r.headers.get("link") ?? "";
        const next = /<[^>]*\/api\/v3(\/[^>]+)>; rel="next"/.exec(link)?.[1];
        return { status: r.status, body: text, next };
      }
      try {
        return { status: r.status, body: JSON.parse(text) as unknown };
      } catch {
        return { status: r.status, body: undefined };
      }
    };

    let token = given;
    if (standIn !== undefined) {
      const note = `${env("LIVE_NAME") ?? "live walk"} ${randomBytes(6).toString("hex")}`;
      const made = await call(
        given,
        "POST",
        `/admin/users/${encodeURIComponent(standIn)}/authorizations`,
        { note },
      );
      const its = (made.body as { token?: unknown } | undefined)?.token;
      if (made.status !== 201 || typeof its !== "string")
        throw new Said(
          `making ${standIn}'s token answered ${String(made.status)}`,
        );
      hide(its);
      opened({ kind: "token", token: its, note });
      token = its;
      // A day, in case everything that ends it fails.
      const list = await call(token, "GET", "/user/tokens");
      const mine = Array.isArray(list.body)
        ? (list.body as { id: string | number; name: string }[]).find(
            (t) => t.name === note,
          )
        : undefined;
      const shortened =
        mine === undefined
          ? list
          : await call(token, "PATCH", `/user/tokens/${String(mine.id)}`, {
              expires_at: new Date(Date.now() + 86_400_000).toISOString(),
            });
      if (mine === undefined || shortened.status >= 400)
        console.log(
          `live: couldn't shorten the token to a day (${String(shortened.status)}); it's still ended with the walk`,
        );
    }

    const endpoint = env(safari ? "PROGRAM_WEBKIT" : "PROGRAM_BROWSER");
    hide(endpoint);
    const patience = { timeout: 180_000 };
    if (endpoint === undefined)
      browser = safari
        ? await webkit.launch()
        : await chromium.launch({ channel: "chrome" });
    else
      browser = safari
        ? await webkit.connect(endpoint, patience)
        : await chromium.connectOverCDP(endpoint, patience);
    if (slowed) {
      const { protocol, hostname, port } = new URL(origin);
      // Chrome sends plain http, and anything on loopback, past a proxy.
      if (protocol !== "https:")
        throw new Said("--slow needs a githost served over https");
      line = await slowLine(`${hostname}:${port === "" ? "443" : port}`);
    }
    const context = await browser.newContext({
      ...(line === undefined ? {} : { proxy: { server: line.server } }),
      // LOOK_PHONE=1: a phone's window, worked by touch, as scripts/look.ts has it.
      ...(env("LOOK_PHONE") === "1"
        ? {
            viewport: { width: 390, height: 844 },
            hasTouch: true,
            isMobile: true,
          }
        : { viewport: { width: 1440, height: 900 }, hasTouch: safari }),
      colorScheme: "light",
      deviceScaleFactor: 1,
      timezoneId: env("LOOK_ZONE") ?? "America/Chicago",
    });
    await signIn(context, origin, opened, () =>
      call(token, "POST", "/user/web-session", { next: "/robots.txt" }),
    );
    console.log(
      `live: signed in${standIn === undefined ? "" : ` as ${standIn}`}`,
    );
    const guarded = theirs ? await keepUnseen(context, origin) : undefined;

    const { capture } = (await import(captureModule)) as Capture;
    const dir = env("LOOK_OUT") ?? mkdtempSync(join(tmpdir(), "live-"));
    mkdirSync(dir, { recursive: true });
    for (const file of walks) {
      const mark = walks.length > 1 ? `${basename(file, ".ts")}-` : "";
      await run(file, context, {
        base: origin,
        check: (what, ok, saw) => {
          check(
            `${mark === "" ? "" : `${mark.slice(0, -1)}: `}${what}`,
            ok,
            saw,
          );
        },
        guarded,
        slow: (each, uneven) => {
          if (line === undefined)
            throw new Said(
              "this walk slows its connection: run it with --slow",
            );
          line.slow(each, uneven);
        },
        api: async (method, path, body) => {
          if (theirs && THEIRS.test(path))
            throw new Said(
              `${path} is somebody's own to read, so it isn't asked for`,
            );
          return await call(token, method, path, body);
        },
        keep: async (name, full, of) => {
          const png = await inTime(of, name, () =>
            capture(of, { full }).catch(() => capture(of, { full })),
          );
          writeFileSync(join(dir, `${mark}${name}.png`), png);
          console.log(`live: ${join(dir, `${mark}${name}.png`)}`);
        },
      });
    }
  } catch (error) {
    check(`stopped before a walk: ${words(error)}`, false);
  } finally {
    if (!(await finish())) bad++;
    await browser?.close().catch(() => undefined);
    line?.close();
  }
  console.log(`live: ${String(bad)} failed`);
  process.exit(bad === 0 ? 0 : 1);
}

/**
 * Stops this browser opening a page of SEEN, before githost is asked for it. Answers what to wait for once a page is
 * made, for the guard to be on it.
 */
async function keepUnseen(
  context: BrowserContext,
  origin: string,
): Promise<() => Promise<void>> {
  const isSeen = (address: string): boolean => {
    const url = new URL(address);
    return url.origin === origin && SEEN.test(url.pathname);
  };
  await context.route(
    (url) => isSeen(url.href),
    async (route) => {
      await route.abort("blockedbyclient");
    },
  );
  // Playwright's route is asked about a request's first address only. Chrome also asks about each one a redirect
  // leads to, before sending it.
  const guard = async (page: Page): Promise<void> => {
    const chrome = await context.newCDPSession(page);
    chrome.on("Fetch.requestPaused", ({ requestId, request }) => {
      void (
        isSeen(request.url)
          ? chrome.send("Fetch.failRequest", {
              requestId,
              errorReason: "BlockedByClient",
            })
          : chrome.send("Fetch.continueRequest", { requestId })
      ).catch(() => undefined);
    });
    await chrome.send("Fetch.enable", {
      patterns: [
        "/",
        "/\\?*",
        "/notifications*",
        "/changelog*",
        "/issues*",
        "/user/ready*",
      ].map((path) => ({ urlPattern: origin + path })),
    });
  };
  // A page the walk's page opens may be on its way before this reaches it, so what did open is told.
  let last = Promise.resolve();
  context.on("page", (page) => {
    last = guard(page);
    // One that closed first needs none. The walk's own page is waited for, and fails there.
    last.catch(() => undefined);
  });
  context.on("response", (r) => {
    if (isSeen(r.url()) && r.request().isNavigationRequest())
      check(
        `a redirect opened ${new URL(r.url()).pathname} on somebody's own account, which marks things as seen. Tell them`,
        false,
      );
  });
  return () => last;
}

/** Opens a sign-in link in the browser, once more after a minute if githost says there were too many. */
async function signIn(
  context: BrowserContext,
  origin: string,
  opened: (what: Opened) => void,
  link: () => Promise<{ status: number; body: unknown }>,
): Promise<void> {
  const page = await context.newPage();
  for (let again = true; ; again = false) {
    const made = await link();
    const url = (made.body as { url?: unknown } | undefined)?.url;
    if (made.status !== 201 || typeof url !== "string")
      throw new Said(`making the sign-in link answered ${String(made.status)}`);
    hide(new URL(url, origin).searchParams.get("code") ?? undefined);
    let why: string | undefined;
    try {
      await page.goto(url, { waitUntil: "load", timeout: 60_000 });
      await page.waitForURL(
        (at) => !at.pathname.startsWith("/signin/session"),
        {
          timeout: 30_000,
        },
      );
    } catch (error) {
      why = failure(error);
    }
    // Whatever came of it, a cookie means there's a browser to sign out.
    const cookie = (await context.cookies(origin)).find((c) =>
      SESSION.test(c.name),
    );
    if (cookie !== undefined) {
      hide(cookie.value);
      opened({ kind: "browser", name: cookie.name, value: cookie.value });
    }
    if (why !== undefined)
      throw new Said(`opening the sign-in link failed: ${why}`);
    if (cookie !== undefined) break;
    const busy = /Too many attempts/.test(
      await page.locator("body").innerText(),
    );
    if (!busy || !again)
      throw new Said(
        busy
          ? "githost says there were too many sign-ins from here, twice"
          : "the sign-in link signed nobody in",
      );
    console.log(
      "live: too many sign-ins from here just now; trying once more in a minute",
    );
    await wait(65_000);
  }
  await page.close();
}

/**
 * Says of a page that never came whether the browser had sent its request, or never got a connection to send it on: the
 * second never reached githost. Chrome's own events, since Playwright's timing says neither until there's an answer.
 */
async function sayUnanswered(
  context: BrowserContext,
  page: Page,
): Promise<void> {
  const chrome = await context.newCDPSession(page);
  const asked = new Map<string, { path: string; at: number; sent: boolean }>();
  chrome.on("Network.requestWillBeSent", (r) => {
    // Its path alone: a query may hold a code.
    if (r.type === "Document")
      asked.set(r.requestId, {
        path: new URL(r.request.url).pathname,
        at: Date.now(),
        sent: false,
      });
  });
  chrome.on("Network.requestWillBeSentExtraInfo", (r) => {
    const a = asked.get(r.requestId);
    if (a !== undefined) a.sent = true;
  });
  chrome.on("Network.responseReceived", (r) => {
    asked.delete(r.requestId);
  });
  chrome.on("Network.loadingFailed", (r) => {
    const a = asked.get(r.requestId);
    asked.delete(r.requestId);
    if (a === undefined || Date.now() - a.at < UNANSWERED_MS) return;
    console.log(
      `live: ${a.path}, asked for at ${new Date(a.at).toISOString()}, had no answer in ${String(Date.now() - a.at)} ms: ${a.sent ? "the browser had sent it" : "the browser never got a connection to send it on"} (${r.errorText})`,
    );
  });
  await chrome.send("Network.enable");
}

/** A picture within its time, or why there's none: a browser that stopped answering reads like a fault in the page otherwise. */
async function inTime(
  page: Page,
  name: string,
  take: () => Promise<Buffer>,
): Promise<Buffer> {
  const picture = take();
  // Late, it fails as the browser closes, when nobody waits for it any more.
  picture.catch(() => undefined);
  const png = await within(picture, PICTURE_MS);
  if (png !== undefined) return png;
  const answers = await within(
    page.evaluate("true").catch(() => undefined),
    5_000,
  );
  throw new Said(
    `the picture "${name}" wasn't done after ${String(PICTURE_MS / 1_000)} seconds, and the page ${answers === undefined ? "answers nothing at all: that's the browser, and says nothing of githost" : "still answers"}`,
  );
}

/** What `work` comes to, or undefined once `ms` have passed. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let clock: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((done) => {
        clock = setTimeout(() => {
          done(undefined);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(clock);
  }
}

async function run(
  file: string,
  context: BrowserContext,
  given: Pick<LiveWalk, "base" | "check" | "api" | "slow"> & {
    keep: (name: string, full: boolean, of: Page) => Promise<void>;
    guarded: (() => Promise<void>) | undefined;
  },
): Promise<void> {
  const page = await context.newPage();
  await given.guarded?.();
  page.setDefaultTimeout(30_000);
  const steps: { what: string; line: number }[] = [];
  let status: number | undefined;
  let over = false;
  let walking: Promise<void> | undefined;
  let late = false;
  page.on("response", (r) => {
    if (r.request().isNavigationRequest() && r.frame() === page.mainFrame())
      status = r.status();
  });
  if (context.browser()?.browserType().name() === "chromium")
    await sayUnanswered(context, page);
  const says: LiveWalk["check"] = (what, ok, saw) => {
    if (!over) given.check(what, ok, saw);
  };
  const path = resolve(file);
  try {
    const module = (await import(pathToFileURL(path).href)) as {
      default: (w: LiveWalk) => Promise<void>;
      minutes?: number;
    };
    const asked = Number(env("LIVE_MINUTES") ?? 0) * 60_000;
    const limit =
      asked > 0 ? asked : Math.max(WALK_MS, (module.minutes ?? 0) * 60_000);
    walking = module.default({
      page,
      context,
      base: given.base,
      slow: given.slow,
      check: says,
      api: async (method, path, body) => {
        // One that ran out of time, and then of time to take away what it made, may still be going.
        if (over) throw new Said("the walk is over");
        return await given.api(method, path, body);
      },
      step: (what) => {
        steps.push({ what, line: linesIn(new Error(), path).at(-1) ?? 0 });
      },
      shot: (name, full = false, of = page) => given.keep(name, full, of),
    });
    const done = walking.then(() => true);
    // Late, its failure is the closed page's, and this has said already that it ran out of time.
    done.catch(() => undefined);
    late = (await within(done, limit)) === undefined;
    if (late)
      throw new Said(`not done after ${String(limit / 60_000)} minutes`);
  } catch (error) {
    // A walk's own `finally` may have gone on to a later step: the one that failed began above the failing line.
    const line =
      error instanceof Error ? linesIn(error, path).at(-1) : undefined;
    const step =
      steps.findLast((s) => line === undefined || s.line <= line) ??
      steps.at(-1);
    const at = URL.canParse(page.url()) ? new URL(page.url()).pathname : "";
    says(
      `the walk stopped at "${step?.what ?? "its start"}": ${words(error, path)}; the page was ${at}, ${status === undefined ? "with no answer yet" : String(status)}`,
      false,
    );
    if (/ERR_BLOCKED_BY_CLIENT/.test(String(error)))
      console.log(
        "live: that page marks things as seen for whoever is signed in, so it isn't opened on somebody's own account",
      );
  } finally {
    // However stuck its page is, closing it ends what the walk waits for there.
    await within(
      page.close().catch(() => undefined),
      5_000,
    );
    // So its own `finally` runs, and takes away what it made.
    if (late && walking !== undefined) {
      const away = await within(
        walking.then(
          () => true,
          () => true,
        ),
        AWAY_MS,
      );
      if (away === undefined)
        says(
          "it didn't come to its end, so what it made may still be there",
          false,
        );
    }
    over = true;
  }
}

if (import.meta.main) {
  maskOutput();
  // Whoever read what this prints may have gone, as `| head` does. Unheard, each line's failure came back here to be
  // printed, which failed again, and the walk never got to its end.
  for (const stream of [process.stdout, process.stderr])
    stream.on("error", () => undefined);
  hideProxies();
  setGlobalProxyFromEnv();
  await main().catch((error: unknown) => {
    console.log(`FAIL live: ${words(error)}`);
    process.exit(1);
  });
}
