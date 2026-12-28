// A browser window for somebody who has never seen githost, worked only by its pictures. Whoever builds a page knows where
// everything is, so they can't see what's hard to find. Somebody new can, and says so (githost/program#489).
//
// It's a walk, so it runs on a made-up team or on a deployed githost, signed in and signed out for you:
//
//   NEWCOMER=<folder> START=/harbor/host node scripts/look.ts --walk scripts/newcomer.ts
//   NEWCOMER=<folder> START=/codespaces GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/newcomer.ts
//
// It makes two folders in <folder>. `desk` is all the newcomer needs, and all they're told of: `node b.ts <what>`, after
// which `screen.png` is the window. `trail` is yours: a picture of every step, and steps.txt with when each was taken, what a press landed on and whether the page moved.
// LOOK_PHONE=1 gives a phone's window, worked by `tap`. `node b.ts bye` in the desk ends it, and so do 90 minutes.
// `node b.ts help` lists what they can do, which is `STEPS` below. A phone has `tap` in place of a pointer's own.
// No keyboard comes up over the page, as a real phone's would.
//
// "Somebody new to it" in docs/contributing/checking-pages.md says how to ask one, and what to make of what they say.
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import type { Page } from "playwright-core";
import { env } from "./env.ts";
import type { Walk } from "./look.ts";

export const minutes = 90;

/** The longest one step may take: `wait` may be a minute itself. After it the page isn't coming back (githost/githost#1122). */
const STEP_MOST_MS = 90_000;

const EITHER =
  "scroll X Y AMOUNT, type WORDS, key Enter, wait SECONDS, back, home (open the site anew, by its own address), close (this tab), bye (when they've finished)";
/** What a newcomer can do in the window, with a pointer and on a phone. */
const STEPS = {
  pointer: `look, click X Y, double X Y, right X Y, hover X Y, drag X Y X2 Y2, ${EITHER}. Keys go together as ControlOrMeta+s.`,
  phone: `look, tap X Y, ${EITHER}`,
};

// tests/ui has its own config, with the DOM lib: imported by a name tsc doesn't follow, as scripts/look.ts does.
interface Capture {
  capture: (page: Page) => Promise<Buffer>;
}
const captureModule = "../tests/ui/capture.ts";

/** What a press moves or lands on, for whoever wonders later why one did nothing (githost/githost#1072). */
const PRESSES = ["tap", "click", "double", "right"];
const scrolled = (page: Page): Promise<string> =>
  page
    .evaluate(
      "`${Math.round(scrollY)} of ${document.documentElement.scrollHeight - innerHeight}`",
    )
    .then(String, () => "?");
const under = (page: Page, x: number, y: number): Promise<string> =>
  page
    .evaluate(
      `(() => {
        const el = document.elementFromPoint(${String(x)}, ${String(y)});
        const press = el?.closest("a, button, summary, label, input") ?? el;
        return press === null ? "nothing" : press.tagName.toLowerCase() + " " + JSON.stringify(press.textContent.trim().replaceAll(/\\s+/g, " ").slice(0, 40));
      })()`,
    )
    .then(String, () => "?");

/** An address without what may be a secret in it, and an error without the request it quotes. */
const pathOf = (page: Page): string =>
  URL.canParse(page.url()) ? new URL(page.url()).pathname : "a blank page";
/** What an address asks for, by name alone: two pages at one path are told apart, as before and after a delete. */
const askedOf = (page: Page): string => {
  const names = URL.canParse(page.url())
    ? [...new URL(page.url()).searchParams.keys()]
    : [];
  return names.length === 0 ? "" : `?${names.join("&")}`;
};
const firstLine = (e: unknown): string =>
  String(e)
    .split("\n", 1)
    .join("")
    .replace(/(https?:\/\/[^\s?#"]+)[?#][^\s"]*/g, "$1")
    .slice(0, 400);

export default async function newcomer({
  page: first,
  context,
  base,
  check,
}: Pick<Walk, "page" | "context" | "base" | "check">): Promise<void> {
  const folder = resolve(env("NEWCOMER") ?? "newcomer");
  const desk = join(folder, "desk");
  const trail = join(folder, "trail");
  mkdirSync(desk, { recursive: true });
  mkdirSync(trail, { recursive: true });
  const { capture } = (await import(captureModule)) as Capture;
  const phone = env("LOOK_PHONE") === "1";

  let page = first;
  let asked = "";
  let steps = 0;
  /** How often the window has hung: a step from before the last time is over, and presses nothing in the new one. */
  let hangs = 0;
  const began = Date.now();
  const watch = (p: Page): void => {
    p.setDefaultTimeout(15_000);
    p.on("response", (r) => {
      if (r.status() === 429) asked = "the site asks for a pause: stop here";
    });
  };
  watch(page);
  // A link that opens a tab: they go along, as a person would.
  context.on("page", (p) => {
    watch(p);
    page = p;
  });
  await page.goto(base + (env("START") ?? "/"), { waitUntil: "load" });

  const act = async (what: string, a: readonly string[]): Promise<void> => {
    const [x, y, x2, y2] = a.map(Number);
    const at = (): [number, number] => {
      if (x === undefined || y === undefined || Number.isNaN(x + y))
        throw new Error(`${what} where? Give X and Y`);
      return [x, y];
    };
    if (phone && ["click", "double", "right", "hover", "drag"].includes(what))
      throw new Error("this is a phone: tap X Y");
    switch (what) {
      case "look":
        return;
      case "tap":
        return await page.touchscreen.tap(...at());
      case "click":
        return await page.mouse.click(...at());
      case "double":
        return await page.mouse.dblclick(...at());
      case "right":
        return await page.mouse.click(...at(), { button: "right" });
      case "hover":
        return await page.mouse.move(...at());
      case "drag":
        await page.mouse.move(...at());
        await page.mouse.down();
        await page.mouse.move(x2 ?? 0, y2 ?? 0, { steps: 8 });
        return await page.mouse.up();
      case "scroll":
        if (x2 === undefined || Number.isNaN(x2))
          throw new Error("scroll how far? Give X, Y and an amount");
        await page.mouse.move(...at());
        return await page.mouse.wheel(0, x2);
      case "type":
        return await page.keyboard.type(a.join(" "), { delay: 35 });
      case "key":
        return await page.keyboard.press(a[0] ?? "");
      case "wait":
        return await page.waitForTimeout(Math.min(60, x ?? 1) * 1000);
      case "home":
        await page.goto(`${base}/`, { waitUntil: "load" });
        return;
      case "back":
        // Not goBack(): it waits for the page to load, and one the browser had kept in memory comes back without loading.
        await page.evaluate("void setTimeout(() => history.back(), 0)");
        await page.waitForTimeout(500);
        // Before the first page there's only a blank one, with no way on from it.
        if (page.url() === "about:blank") {
          await page.evaluate("void setTimeout(() => history.forward(), 0)");
          throw new Error("there's nothing to go back to");
        }
        return;
      case "close": {
        const left = context.pages().filter((p) => p !== page);
        const last = left.at(-1);
        if (last === undefined) throw new Error("that's the only tab");
        await page.close();
        page = last;
        await page.bringToFront();
        // A headless Chrome takes every tab to be in view, so a page that looks again on coming back never would.
        await page.evaluate(
          "void document.dispatchEvent(new Event('visibilitychange'))",
        );
        return;
      }
      default:
        throw new Error(
          `${what === "help" ? "" : `there's no "${what}". `}The steps are: ${STEPS[phone ? "phone" : "pointer"]}`,
        );
    }
  };

  /** `done`, or an error once a step has had its time: a page that hangs answers nothing, not even that it has. */
  const inTime = async <T>(done: Promise<T>): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, no) => {
      timer = setTimeout(() => {
        no(new Error("late"));
      }, STEP_MOST_MS);
    });
    try {
      return await Promise.race([done, late]);
    } finally {
      clearTimeout(timer);
    }
  };
  /** One step in time; else the window anew at the same address, and that it was. */
  const step = async (what: string, a: readonly string[]): Promise<string> => {
    const said = stepIn(what, a);
    try {
      return await inTime(said);
    } catch {
      hangs++;
      const hung = page;
      const at = hung.url();
      const size = hung.viewportSize();
      // It may never close, so nothing waits for it.
      void hung.close().catch(() => undefined);
      page = await context.newPage();
      if (size !== null) await page.setViewportSize(size);
      await page.goto(at, { waitUntil: "load" }).catch(() => undefined);
      const words =
        "The window stopped answering, so it has been opened again at the same page. What you hadn't sent is gone.";
      console.log(`the window hung at step ${String(steps)}: ${what}`);
      appendFileSync(join(trail, "steps.txt"), `${words}\n`);
      return `${words} ${await inTime(stepIn("look", []))}`;
    }
  };
  const stepIn = async (
    what: string,
    a: readonly string[],
  ): Promise<string> => {
    steps++;
    const before = hangs;
    const over = (): boolean => before !== hangs;
    let wrong = "";
    let pressed = "";
    try {
      if (asked !== "") throw new Error(asked);
      const [x = NaN, y = NaN] = a.map(Number);
      const press = PRESSES.includes(what) && !Number.isNaN(x + y);
      const from = pathOf(page);
      if (press)
        pressed = ` | on ${await under(page, x, y)}, the page at ${await scrolled(page)}`;
      if (over()) return "";
      await act(what, a);
      // What a press starts has begun to show, as it would to somebody looking up from the mouse.
      await page.waitForTimeout(what === "look" ? 100 : 900);
      if (press && pathOf(page) === from)
        pressed += `, then ${await scrolled(page)}`;
      const picture = await capture(page);
      if (over()) return "";
      writeFileSync(
        join(trail, `${String(steps).padStart(3, "0")}.png`),
        picture,
      );
      writeFileSync(join(desk, "screen.png"), picture);
    } catch (e) {
      wrong = firstLine(e);
    }
    if (over()) return "";
    const seconds = String(Math.round((Date.now() - began) / 1000));
    appendFileSync(
      join(trail, "steps.txt"),
      `${String(steps).padStart(3, "0")} ${seconds}s ${[what, ...a].join(" ")} | ${pathOf(page)}${askedOf(page)}${pressed}${wrong === "" ? "" : ` | ${wrong}`}\n`,
    );
    return wrong === "" ? `${pathOf(page)}  (picture: screen.png)` : wrong;
  };

  // The window is signed in, so only who has the desk can work it.
  const key = randomBytes(16).toString("hex");
  await new Promise<void>((over) => {
    let last = Promise.resolve();
    const server = createServer((q, r) => {
      if (q.url !== `/${key}`) {
        r.writeHead(404).end();
        return;
      }
      let body = "";
      q.on("data", (piece: Buffer) => {
        body += piece.toString();
      });
      q.on("end", () => {
        const [what = "look", ...a] = JSON.parse(body) as string[];
        if (what === "bye") {
          r.end("The window is closed.");
          server.close();
          over();
          return;
        }
        // One at a time, in the order they're asked.
        last = last.then(async () => {
          r.end(await step(what, a));
        });
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const at = server.address();
      const port = typeof at === "object" && at !== null ? at.port : 0;
      writeFileSync(
        join(desk, "window"),
        `http://127.0.0.1:${String(port)}/${key}`,
        { mode: 0o600 },
      );
      copyFileSync(
        join(import.meta.dirname, "newcomer-hand.ts"),
        join(desk, "b.ts"),
      );
      void step("look", []).then((said) => {
        console.log(`the window is open: ${said}`);
        console.log(`give them ${desk}`);
      });
    });
  });
  check("the newcomer's window was used", steps > 1, { steps });
}
