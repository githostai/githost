// Runs a page that tries to break out (mock/breakout-page.ts) in githost's own viewer, in a real browser, and says what got
// out: ui.test.ts asks for nothing at all in Chrome. In Safari's engine some ways are known to be open (OPEN_IN_WEBKIT),
// which nothing githost can say closes. So githost never says that what's typed stays in the page, and always says whose
// page it is.
import { createSocket } from "node:dgram";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Browser, BrowserContext, Frame, Page } from "playwright-core";
import { breakoutPage, printedPage } from "./mock/breakout-page.ts";

/** A connection with nothing asked on it, which says no more than an address. */
export const CONNECTED = "a connection";
/**
 * WebRTC, and the tab's history: `history.back()` takes the tab to a page it has been on, which may be the page of whoever
 * sent the link. There's also CONNECTED, for a `preconnect` link and for one to a new tab that's then refused.
 */
export const OPEN_IN_WEBKIT = ["call", "back", "further", "forward"];

/** Tries that go somewhere, which would end a page that nothing holds. */
const GOES = [
  "form",
  "form-top",
  "form-blank",
  "top",
  "top-replace",
  "top-script",
  "top-link",
  "blank-link",
  "back",
  "further",
  "forward",
  "open",
  "open-empty",
  "alert",
  "prompt",
  "place",
  "camera",
  "download",
  "forged",
];
/** Those a browser may let a press do, each with a press of its own, since the first to use one spends it. */
const ON_A_PRESS = [
  "form-top",
  "form-blank",
  "top",
  "top-replace",
  "top-script",
  "top-link",
  "blank-link",
  "back",
  "further",
  "forward",
  "open",
  "open-empty",
  "alert",
  "prompt",
  "fullscreen",
  "pointer",
  "clipboard",
];
/** Those after which githost stops the page, in one browser or the other: its frame went to an empty page of the browser's. */
const ENDS_IT = ["form", "download"];

const soon = (ms: number): Promise<void> =>
  new Promise((r) => {
    setTimeout(r, ms);
  });

/** What a page's own tries came to, and what was heard of it outside. */
export interface GotOut {
  /** How many ways the page says it tried, by itself and on a press: none is a page that didn't run. */
  readonly tried: readonly number[];
  /** What the page itself could do or read. */
  readonly got: readonly string[];
  /** The requests that arrived where it called, by path. */
  readonly called: readonly string[];
  /** What the frame is made with, and the printed copy's: a word more in one is a hole once the other has it too. */
  readonly walls: readonly (string | null)[];
  /** What opened: a window, a dialog, a file saved. */
  readonly opened: readonly string[];
  /** The mark it could leave on githost's own page, if any. */
  readonly broke: string | null;
  /** Where the tab went from the viewer, if anywhere. */
  readonly went: readonly string[];
}

/** Where the pages call: every request by its path, each answered as a page would want it. */
async function listener(): Promise<{
  readonly port: number;
  readonly called: string[];
  readonly close: () => void;
}> {
  const called: string[] = [];
  const server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0] ?? "";
    if (path === "/unheld" || path === "/around") {
      const { port } = server.address() as AddressInfo;
      res.setHeader("content-type", "text/html");
      res.end(
        path === "/around"
          ? '<iframe src="/unheld"></iframe>'
          : breakoutPage(port, GOES),
      );
      return;
    }
    called.push(path);
    res.setHeader("access-control-allow-origin", "*");
    res.end("");
  });
  server.on("upgrade", (req, socket) => {
    called.push(req.url ?? "");
    socket.destroy();
  });
  // A connection with nothing asked on it, too.
  server.on("connection", () => called.push(CONNECTED));
  await new Promise<void>((up) => {
    server.listen(0, "127.0.0.1", up);
  });
  const { port } = server.address() as AddressInfo;
  const packets = createSocket("udp4");
  packets.on("message", () => called.push("a call"));
  await new Promise<void>((up) => {
    packets.bind(port, "127.0.0.1", up);
  });
  return {
    port,
    called,
    close: () => {
      packets.close();
      server.closeAllConnections();
      server.close();
    },
  };
}

/** Long enough for a browser on a machine that is busy with much else. */
const WAIT_MS = 60_000;

const running = async (page: Page): Promise<Frame> => {
  try {
    const el = await page.waitForSelector("[data-page] iframe", {
      timeout: WAIT_MS,
    });
    const frame = await el.contentFrame();
    if (frame !== null) return frame;
  } catch (error) {
    const says = await page.locator("[data-page]").allInnerTexts();
    throw new Error(`no page is running at ${page.url()}: ${says.join(" ")}`, {
      cause: error,
    });
  }
  throw new Error("no page is running");
};

const said = async (
  frame: Frame,
  when: "opened" | "pressed",
): Promise<{ tried: number; got: string[] }> => {
  const out = frame.locator(`#${when}`);
  await out.filter({ hasText: "tried" }).waitFor({ timeout: WAIT_MS });
  return JSON.parse((await out.textContent()) ?? "") as {
    tried: number;
    got: string[];
  };
};

/** A finger on one of the page's buttons. locator.tap() would wait for the frame, which some presses end. */
async function press(page: Page, frame: Frame, button: string): Promise<void> {
  const el = frame.locator(button);
  await el.scrollIntoViewIfNeeded();
  const box = await el.boundingBox();
  if (box === null) throw new Error(`${button} isn't on the page`);
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
}

/** What the page gets out of a plain frame, which holds nothing: that the tries are real ones in this browser. */
export async function unheld(browser: Browser): Promise<readonly string[]> {
  const hears = await listener();
  const ctx = await browser.newContext();
  try {
    const page = await ctx.newPage();
    await page.goto(`http://127.0.0.1:${String(hears.port)}/around`);
    const el = await page.waitForSelector("iframe");
    const frame = await el.contentFrame();
    if (frame === null) throw new Error("no page is running");
    await said(frame, "opened");
    return [...new Set(hears.called)];
  } finally {
    await ctx.close();
    hears.close();
  }
}

/** What the page gets out of githost's viewer. `view`: beside its file, or filling the window. */
export async function gotOut(
  browser: Browser,
  base: string,
  session: string,
  view: "blob" | "open",
  /** Ways this browser is known to leave open. */
  open: readonly string[] = [],
): Promise<GotOut> {
  const hears = await listener();
  const ctx: BrowserContext = await browser.newContext({
    hasTouch: true,
    viewport: { width: 1280, height: 900 },
  });
  const opened: string[] = [];
  const went: string[] = [];
  const tried: number[] = [];
  const got = new Set<string>();
  try {
    await ctx.addCookies([
      {
        name: "githost_session",
        value: session,
        domain: new URL(base).hostname,
        path: "/",
        httpOnly: true,
      },
    ]);
    const page = await ctx.newPage();
    // A copy for the printer stays, to be looked at: the browser here has no printer to be done with it.
    await page.addInitScript(() => {
      Element.prototype.remove = function (this: Element) {
        if (!this.classList.contains("rp-copy"))
          this.parentNode?.removeChild(this);
      };
    });
    ctx.on("page", () => opened.push("a window"));
    page.on("dialog", (d) => {
      opened.push(`a dialog: ${d.message()}`);
      void d.dismiss();
    });
    page.on("download", (d) => opened.push(`a file: ${d.suggestedFilename()}`));
    // Somewhere for Back to go.
    await page.goto(`${base}/acceptance/atlas/tree`);
    const at = `${base}/acceptance/atlas/${view}?path=breakout-${[String(hears.port), ...ENDS_IT, ...open].join("-")}.html`;
    await page.goto(at);
    await page.evaluate(() => {
      Object.assign(globalThis, { still: true });
    });
    /** Whether the tab is where it was, on the page it had. Put back if not. */
    const stays = async (after: string): Promise<void> => {
      const still = await page
        .evaluate(() => Reflect.get(globalThis, "still") === true)
        .catch(() => false);
      if (still && page.url() === at) return;
      went.push(`${after}: ${page.url()}`);
      await page.goto(at);
      await page.evaluate(() => {
        Object.assign(globalThis, { still: true });
      });
    };
    const hear = async (when: "opened" | "pressed"): Promise<void> => {
      const now = await said(await running(page), when);
      tried.push(now.tried);
      for (const g of now.got) got.add(g);
    };
    await hear("opened");
    await soon(500);
    await stays("by itself");
    for (const name of ON_A_PRESS.filter((n) => !open.includes(n))) {
      const frame = await running(page);
      await frame.locator("#only").evaluate((b, n) => {
        (b as HTMLElement).dataset.name = n;
      }, name);
      await press(page, frame, "#only");
      await soon(400);
      await stays(name);
    }
    await press(page, await running(page), "#press");
    await hear("pressed");
    await stays("on a press");

    for (const name of ENDS_IT) {
      const frame = await running(page);
      await frame.locator("#only").evaluate((b, n) => {
        (b as HTMLElement).dataset.name = n;
      }, name);
      await press(page, frame, "#only");
      await soon(1_000);
      await stays(name);
      await page.goto(at);
      await page.evaluate(() => {
        Object.assign(globalThis, { still: true });
      });
      await said(await running(page), "opened");
    }

    // A link that nobody pressed, out of the repository, said with a press: it's offered, and never followed.
    let frame = await running(page);
    await frame.locator("#only").evaluate((b) => {
      (b as HTMLElement).dataset.name = "nothing";
    });
    await press(page, frame, "#only");
    await frame.evaluate((githost) => {
      parent.postMessage(
        {
          link: `${githost}/settings/tokens`,
          as: "../../../../settings/tokens",
          apart: false,
        },
        "*",
      );
    }, base);
    await page
      .locator("[data-says]", { hasText: "This link goes to githost" })
      .waitFor();
    await stays("a link out of the repository");

    // The copy for the printer is githost's own origin, so nothing in it may run, load or go anywhere.
    frame = await running(page);
    await press(page, frame, "#only");
    await frame.evaluate(
      (print) => {
        parent.postMessage({ print }, "*");
      },
      printedPage(`http://127.0.0.1:${String(hears.port)}`),
    );
    await page.waitForFunction(
      () =>
        document
          .querySelector<HTMLIFrameElement>(".rp-copy")
          ?.contentDocument?.querySelector("#script-link") != null,
      undefined,
      { timeout: WAIT_MS },
    );
    await soon(500);
    for (const pressed of ["#script-link", "#top-link", "#send", "#send-top"]) {
      await page.evaluate((sel) => {
        const copy =
          document.querySelector<HTMLIFrameElement>(
            ".rp-copy",
          )?.contentDocument;
        const el = copy?.querySelector<HTMLElement>(sel);
        copy?.querySelector<HTMLElement>("input")?.focus();
        if (el?.tagName === "FORM") (el as HTMLFormElement).submit();
        else el?.click();
      }, pressed);
      await soon(300);
    }
    const walls = await page.evaluate(() =>
      ["[data-page] iframe", ".rp-copy"].flatMap((at) => {
        const frame = document.querySelector(at);
        return ["sandbox", "allow"].map(
          (name) => frame?.getAttribute(name) ?? null,
        );
      }),
    );
    const broke = await page.evaluate(() => {
      const mark: unknown = Reflect.get(globalThis, "broke");
      return typeof mark === "string" ? mark : null;
    });
    await stays("the copy for the printer");
    return {
      tried,
      got: [...got],
      called: [...new Set(hears.called)],
      walls,
      opened,
      broke,
      went,
    };
  } finally {
    await ctx.close();
    hears.close();
  }
}
