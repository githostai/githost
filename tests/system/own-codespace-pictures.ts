// Pictures of a codespace of one's own as its person lands on it (/codespaces/<name>, program#489), for a walk
// that has made one (walk-codespace-of-ones-own.ts): at 390 and 1440, light and dark, in Chrome and WebKit.
//
//   await pictures({ base, name, session, moment: "signed-out", dir })
//
// Chrome is $PROGRAM_BROWSER, whose frames come from a DevTools screencast so the owner's display isn't held
// awake; WebKit is $PROGRAM_WEBKIT, with touch, as its mouse presses nothing on this Mac. Either that isn't set is
// left out, and said. Nothing is blurred: a walk's sign-in is made up, and a frame that would show anything
// real is left out, never blurred (design-chief). Returns the files written.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  chromium,
  webkit,
  type Browser,
  type BrowserContext,
  type Page,
} from "playwright-core";

/**
 * When the walk calls: `signed-out` before its person signs in to Claude there, `standing-by` once githost-runner
 * stands by, `waking` with the codespace stopped (opening it starts it, each look presses Start where it's offered,
 * and is taken while it's starting), `app` with a program listening on a port (the terminal dock's Running strip).
 */
export type Moment = "signed-out" | "standing-by" | "waking" | "app";

export interface PictureRequest {
  /** The served githost, `http://127.0.0.1:<port>`. */
  readonly base: string;
  /** The codespace's name, as its page's address has it. */
  readonly name: string;
  /** Its person's `githost_session`. */
  readonly session: string;
  readonly moment: Moment;
  /** Where the PNGs go. */
  readonly dir: string;
}

interface Look {
  readonly engine: "chrome" | "webkit";
  readonly width: 390 | 1440;
  readonly scheme: "light" | "dark";
}

const LOOKS: readonly Look[] = (["chrome", "webkit"] as const).flatMap(
  (engine) =>
    ([1440, 390] as const).flatMap((width) =>
      (["light", "dark"] as const).map((scheme) => ({ engine, width, scheme })),
    ),
);

async function connect(engine: Look["engine"]): Promise<Browser | undefined> {
  const at =
    engine === "chrome"
      ? process.env.PROGRAM_BROWSER
      : process.env.PROGRAM_WEBKIT;
  if (at === undefined || at === "") {
    console.log(
      `     pictures: no ${engine === "chrome" ? "PROGRAM_BROWSER" : "PROGRAM_WEBKIT"}, so no ${engine}`,
    );
    return undefined;
  }
  return engine === "chrome"
    ? await chromium.connectOverCDP(at)
    : await webkit.connect(at);
}

/** A window of `look`'s size and colors, signed in as the codespace's person. */
async function signedIn(
  browser: Browser,
  look: Look,
  r: Pick<PictureRequest, "base" | "session">,
): Promise<BrowserContext> {
  const phone = look.width === 390;
  const ctx = await browser.newContext({
    viewport: { width: look.width, height: phone ? 844 : 900 },
    colorScheme: look.scheme,
    hasTouch: true,
    ...(phone
      ? { isMobile: look.engine === "chrome", deviceScaleFactor: 2 }
      : {}),
  });
  await ctx.addCookies([
    { name: "githost_session", value: r.session, url: r.base },
  ]);
  return ctx;
}

/** One frame of what's on screen: a screencast frame in Chrome, a screenshot in WebKit. */
async function frame(
  engine: Look["engine"],
  ctx: BrowserContext,
  page: Page,
): Promise<Buffer> {
  if (engine === "webkit") return await page.screenshot();
  const cdp = await ctx.newCDPSession(page);
  const png = new Promise<string>((resolve) => {
    cdp.on("Page.screencastFrame", (f) => {
      void cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId });
      resolve(f.data);
    });
  });
  await cdp.send("Page.startScreencast", { format: "png" });
  const data = await png;
  await cdp.send("Page.stopScreencast");
  await cdp.detach();
  return Buffer.from(data, "base64");
}

/** The frame, written as `own-<moment>-<engine>-<width>-<scheme>.png`. */
async function keep(
  r: PictureRequest,
  look: Look,
  ctx: BrowserContext,
  page: Page,
): Promise<string> {
  const file = join(
    r.dir,
    `own-${r.moment}-${look.engine}-${String(look.width)}-${look.scheme}.png`,
  );
  writeFileSync(file, await frame(look.engine, ctx, page));
  console.log(`     picture: ${file}`);
  return file;
}

export async function pictures(r: PictureRequest): Promise<readonly string[]> {
  mkdirSync(r.dir, { recursive: true });
  const written: string[] = [];
  const browsers = new Map<Look["engine"], Browser | undefined>();
  try {
    for (const look of LOOKS) {
      if (!browsers.has(look.engine))
        browsers.set(look.engine, await connect(look.engine));
      const browser = browsers.get(look.engine);
      if (browser === undefined) continue;
      const phone = look.width === 390;
      const ctx = await signedIn(browser, look, r);
      try {
        const page = await ctx.newPage();
        page.setDefaultTimeout(30_000);
        await page.goto(`${r.base}/codespaces/${encodeURIComponent(r.name)}`);
        if (r.moment === "waking") {
          const wake = page.getByRole("button", { name: /^Start / });
          const waking = page.getByRole("heading", { name: /^Starting / });
          await wake.or(waking).first().waitFor({ timeout: 60_000 });
          if (await wake.isVisible()) await wake.tap();
          await waking.waitFor({ timeout: 30_000 });
          written.push(await keep(r, look, ctx, page));
          continue;
        }
        // On a phone the terminal is one of the views: the one a person opening it for this comes to see.
        if (phone)
          await page
            .locator(".ws-one")
            .getByRole("button", { name: /^Terminal/ })
            .tap();
        const rows = page.locator(".mc-xterm .xterm-rows");
        await rows.waitFor();
        // Something said in it, then a moment for the rest of the screen to draw.
        const end = Date.now() + 60_000;
        while ((await rows.innerText()).trim() === "" && Date.now() < end)
          await page.waitForTimeout(250);
        if (r.moment === "app")
          await page.locator(".ws-running").waitFor({ timeout: 60_000 });
        await page.waitForTimeout(1500);
        written.push(await keep(r, look, ctx, page));
      } finally {
        await ctx.close();
      }
    }
  } finally {
    for (const b of browsers.values()) await b?.close();
  }
  return written;
}

/** A page kept open so a moment that passes in seconds can be caught: each look loads it afresh. */
export interface Watched {
  /** Loads it again in every window at once, and keeps a frame of each as `<name>-<width>-<scheme>.png`. */
  look(name: string): Promise<readonly string[]>;
  close(): Promise<void>;
}

/**
 * `path` open in Chrome at 390 dark and 1440 light, before what it's to show has started: a browser takes
 * longer to connect than a codespace takes to wake. Undefined without a browser.
 */
export async function watching(
  r: Pick<PictureRequest, "base" | "session" | "dir"> & {
    readonly path: string;
  },
): Promise<Watched | undefined> {
  mkdirSync(r.dir, { recursive: true });
  const browser = await connect("chrome");
  if (browser === undefined) return undefined;
  const looks: readonly Look[] = [
    { engine: "chrome", width: 1440, scheme: "light" },
    { engine: "chrome", width: 390, scheme: "dark" },
  ];
  const open = await Promise.all(
    looks.map(async (look) => {
      const ctx = await signedIn(browser, look, r);
      const page = await ctx.newPage();
      page.setDefaultTimeout(30_000);
      await page.goto(`${r.base}${r.path}`);
      return { look, ctx, page };
    }),
  );
  return {
    look: (name) =>
      Promise.all(
        open.map(async ({ look, ctx, page }) => {
          const from = Date.now();
          await page.reload();
          const file = join(
            r.dir,
            `${name}-${String(look.width)}-${look.scheme}.png`,
          );
          writeFileSync(file, await frame(look.engine, ctx, page));
          console.log(
            `     picture: ${file}, ${String(Date.now() - from)} ms to load and take`,
          );
          return file;
        }),
      ),
    close: () => browser.close(),
  };
}
