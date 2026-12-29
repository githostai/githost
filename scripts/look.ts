// `node scripts/look.ts [--as <who>] [--walk <file.ts>] [--widths 1440,390] [--themes light,dark] [--webkit] <path>...`:
// pictures of a running githost's pages with a real team in it, on a machine with nothing set up. It starts
// scripts/demo-team.ts (githost, seeded with mara's team), signs in, opens each path at both widths in both
// themes, and prints a line per view: its status, whether it fits its width, any script error. The pictures come
// last, as WebP in base64, so a machine whose only way out is its log (a GitHub runner) can hand them over:
//
//   LOOK <file name> <base64, 8,000 characters a line>
//
// - <who>: mara (the default), one of her agents as `harbor/lead`, or `nobody` for signed out.
// - A path may name a seeded pull request or issue by its key in scripts/seed-team.ts, whatever its number:
//   /harbor/host/pull/{pull:listing}, /harbor/host/issues/{issue:floor},
//   /agents/harbor/lead/sessions/{session:lead} (a long transcript).
// - --walk runs a module of yours, signed in, after the paths: to click, type and check. Its default export gets
//   a Walk (below). `shot` takes a picture, `cut` one part of a page for a public page; `check` says whether something held. A failed check fails the run.
//   Give it more than once for several walks: the team is seeded once, and each walk gets a copy of it as seeded, so
//   nothing one changes reaches the next, and one that fails or runs past WALK_MS doesn't stop the others. Their
//   lines and pictures start with the walk's file name. `export const as = "harbor/lead"` in a walk signs it in as
//   someone other than --as. `export const minutes = 30` gives one that waits on a real deadline longer than WALK_MS.
// - LOOK_OUT=<folder> writes the pictures there, each as it's taken, instead of printing them.
// - LOOK_ZONE=<IANA zone> is the browser's time zone (America/Chicago unless set), so times read as a reader's.
// - --webkit draws in Safari's engine. Press with `locator.tap()` there: where $PROGRAM_WEBKIT says it starts, a mouse
//   press can land off the page, so every window there takes touch.
// - LOOK_PHONE=1 gives a walk a phone's window: 390 by 844, worked by touch (page.touchscreen.tap).
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type Browser,
  type BrowserContext,
  chromium,
  type Page,
  webkit,
} from "playwright-core";
import {
  fileOf,
  logged,
  type Part,
  SCALE,
  takePart,
  webpOf,
  windowsOf,
} from "./cuts.ts";

/** What a walk works with. */
export interface Walk {
  /** A page signed in as --as, at 1440 in light; resize it or emulate dark as you need. */
  page: Page;
  context: BrowserContext;
  base: string;
  /** What the seed made: `pulls` and `issues` by key, mara's `token`. */
  seed: Seeded;
  /** The page as it stands, as <name>.webp; `full` for the whole page. `of`: another page than the walk's own. */
  shot: (name: string, full?: boolean, of?: Page) => Promise<void>;
  /**
   * One part of the page at `path`, for the changelog or /features (scripts/cuts.ts): for a desktop and a phone, in
   * light and dark. `ready` runs on each before its picture, to open a menu, say.
   */
  cut: (
    name: string,
    path: string,
    part: Part & { ready?: ((page: Page) => Promise<void>) | undefined },
  ) => Promise<void>;
  check: (what: string, ok: boolean, saw?: unknown) => void;
  /**
   * Stop githost, change what it has stored in the folder given, and start it again where it was: for what only
   * days of waiting would show, such as an agent that's been quiet since Monday.
   */
  whileDown: (change: (state: string) => void) => Promise<void>;
}
interface Seeded {
  token: string;
  session: string;
  pulls: Record<string, number>;
  issues: Record<string, number>;
  /** Each agent's newest session, by its short name. */
  sessions: Record<string, string>;
  /** Each agent's own token, by its login. */
  agents: Record<string, string>;
  /** The seeded computer, which its sessions run on; undefined where it couldn't be made. */
  runner?: { token: string } | undefined;
  /** The sessions that computer reports as its own. */
  live?: { session: string; agent: string; state: string }[] | undefined;
  /** SEED_MORNING's: mara's own computer, joined and never turned on. */
  laptop?: string | undefined;
}

// tests/ui is checked under its own config, with the DOM lib: imported by a name tsc doesn't follow, as
// scripts/ui-shots.ts does.
interface Capture {
  capture: (page: Page, opts?: { full?: boolean }) => Promise<Buffer>;
}
const captureModule = "../tests/ui/capture.ts";
const { capture: frame } = (await import(captureModule)) as Capture;
/** A picture of `page`. A screenshot in Safari's engine, which has no frames to take, and keeps no display awake. */
const capture = (page: Page, how?: { full?: boolean }): Promise<Buffer> =>
  page.context().browser()?.browserType().name() === "webkit"
    ? page.screenshot({ fullPage: how?.full === true })
    : frame(page, how);

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const opts: Record<string, string> = {
  as: "mara",
  widths: "1440,390",
  themes: "light,dark",
};
const paths: string[] = [];
const walks: string[] = [];
let safari = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const a = args[i] ?? "";
  const name = a.slice(2);
  if (!a.startsWith("--")) paths.push(a);
  else if (name === "webkit") safari = true;
  else if (name === "walk") walks.push(args[++i] ?? "");
  else if (name in opts) opts[name] = args[++i] ?? "";
  else throw new Error(`look: no such option: ${a}`);
}
const { as: who = "mara" } = opts;
if (paths.length === 0 && walks.length === 0)
  throw new Error("usage: node scripts/look.ts [--as who] <path>...");
for (const p of paths)
  if (!p.startsWith("/")) throw new Error(`look: a path starts with /: ${p}`);

const port = await new Promise<number>((done, fail) => {
  const s = createServer();
  s.on("error", fail);
  s.listen(0, "127.0.0.1", () => {
    const at = s.address();
    s.close(() => {
      done(typeof at === "object" && at !== null ? at.port : 0);
    });
  });
});
const base = `http://127.0.0.1:${String(port)}`;
const work = mkdtempSync(join(tmpdir(), "look-"));

let bad = 0;
const check = (what: string, ok: boolean, saw?: unknown): void => {
  if (!ok) bad++;
  console.log(
    `${ok ? "ok  " : "FAIL"} ${what}${saw === undefined ? "" : `  ${JSON.stringify(saw)}`}`,
  );
};

/** demo-team on `work`: the first time it seeds, and after that it serves the state it finds there. */
let demo: ChildProcess | undefined;
async function up(): Promise<void> {
  const child = spawn(
    process.execPath,
    [join(root, "scripts/demo-team.ts"), work],
    {
      cwd: root,
      env: { ...process.env, PORT: String(port) },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  demo = child;
  await new Promise<void>((ready, fail) => {
    child.on("exit", (c) => {
      fail(new Error(`look: demo-team exited ${String(c)}`));
    });
    createInterface({ input: child.stdout }).on("line", (l) => {
      console.log(l);
      if (l.startsWith("demo-team: http")) ready();
    });
  });
}
async function down(): Promise<void> {
  const child = demo;
  demo = undefined;
  if (
    child === undefined ||
    child.exitCode !== null ||
    child.signalCode !== null
  )
    return;
  const gone = new Promise((done) => child.on("exit", done));
  child.kill("SIGTERM");
  await gone;
}
// Whatever ends it takes the served state with it, about 300 MB a run. A signal stops the servers first:
// one still writing would put its files back.
process.on("exit", () => {
  demo?.kill("SIGTERM");
  rmSync(work, { recursive: true, force: true, maxRetries: 3 });
});
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    void down().then(() => process.exit(1));
  });
await up();
// Several walks: the state as seeded, kept aside before anything is opened, for each to start from.
const state = join(work, "state");
const seededState = join(work, "state-as-seeded");
if (walks.length > 1) {
  await down();
  cpSync(state, seededState, { recursive: true });
  await up();
}

const seed = JSON.parse(
  readFileSync(join(work, "seed.json"), "utf8"),
) as Seeded;
const named = (path: string): string =>
  path.replace(
    /\{(pull|issue|session):([^}]+)\}/g,
    (all, kind: string, key: string) => {
      const of: Record<string, number | string> =
        kind === "pull"
          ? seed.pulls
          : kind === "issue"
            ? seed.issues
            : seed.sessions;
      const n = of[key];
      if (n === undefined)
        throw new Error(
          `look: ${all} isn't seeded; there are ${Object.keys(of).join(", ")}`,
        );
      return String(n);
    },
  );

/** The githost_session cookie for `who`; undefined signed out. */
function session(who: string): string | undefined {
  if (who === "nobody") return undefined;
  if (who === "mara") return seed.session;
  const out = execFileSync(
    process.execPath,
    [
      join(root, "scripts/demo-signin.ts"),
      base,
      ...(who.includes("/")
        ? ["--agent", who, "--seed", join(work, "seed.json")]
        : [who]),
    ],
    { encoding: "utf8" },
  );
  return /githost_session=(\S+)/.exec(out)?.[1];
}

/** The longest one walk may take, unless it says it needs longer (its `minutes`): one that waits on a real
 * deadline, such as a runner's 15 minutes, can't take less. */
const WALK_MS = 10 * 60_000;
/** The tallest picture, in pixels. */
const PIECE = 1800;
const pictures: { file: string; webp: Buffer }[] = [];
const dir = process.env.LOOK_OUT ?? "";
if (dir !== "") mkdirSync(dir, { recursive: true });
/** The browser at `endpoint`. A busy machine can take minutes to start one, and the seeding is already paid for. */
async function connect(endpoint: string): Promise<Browser> {
  for (let left = 2; ; left--)
    try {
      return await chromium.connectOverCDP(endpoint, { timeout: 180_000 });
    } catch (e) {
      if (left === 0) throw e;
      console.error(`look: no browser yet: ${String(e).slice(0, 200)}`);
    }
}
try {
  const browser =
    process.env.PROGRAM_BROWSER !== undefined &&
    process.env.PROGRAM_BROWSER !== ""
      ? await connect(process.env.PROGRAM_BROWSER)
      : await chromium.launch({ channel: "chrome" });
  const blank = await browser.newPage();
  const at = process.env.PROGRAM_WEBKIT ?? "";
  /** What draws the pages. Chrome still makes each picture a WebP, which WebKit can't. */
  const drawing = !safari
    ? browser
    : at === ""
      ? await webkit.launch()
      : await webkit.connect(at, { timeout: 180_000 });
  /**
   * Keep a picture, as WebP through Chrome's canvas: a fifth of a PNG's size, and no image library. A long
   * page is cut into pieces of at most PIECE, <name>.1.webp and on, since an agent can't read a taller one.
   */
  const keep = async (name: string, png: Buffer): Promise<void> => {
    const urls: unknown = await blank.evaluate(`(async () => {
      const img = new Image();
      img.src = "data:image/png;base64,${png.toString("base64")}";
      await img.decode();
      const out = [];
      for (let y = 0; y < img.height; y += ${String(PIECE)}) {
        const c = document.createElement("canvas");
        c.width = img.width;
        c.height = Math.min(img.height - y, ${String(PIECE)});
        c.getContext("2d").drawImage(img, 0, -y);
        out.push(c.toDataURL("image/webp", 0.8));
      }
      return out;
    })()`);
    if (!Array.isArray(urls)) throw new Error("look: the browser made no WebP");
    urls.forEach((url: unknown, i) => {
      if (typeof url !== "string" || !url.startsWith("data:image/webp"))
        throw new Error("look: the browser made no WebP");
      const file = `${name}${urls.length > 1 ? `.${String(i + 1)}` : ""}.webp`;
      const webp = Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
      pictures.push({ file, webp });
      if (dir !== "") writeFileSync(join(dir, file), webp);
    });
  };
  /** WebKit's word that a size changed while it was being laid out, as when a walk resizes the window: nothing failed. */
  const harmless = (e: Error): boolean =>
    safari && e.message.startsWith("ResizeObserver loop");
  const open = async (
    width: number,
    theme: string,
    cookie: string | undefined,
    scale = 1,
    touch = false,
  ): Promise<{ context: BrowserContext; page: Page; errors: string[] }> => {
    const context = await drawing.newContext({
      viewport: { width, height: width < 600 ? 844 : 900 },
      colorScheme: theme === "dark" ? "dark" : "light",
      deviceScaleFactor: scale,
      hasTouch: touch || safari,
      isMobile: touch,
      // A reader's own zone, not the machine's UTC, so a picture shows that times follow the reader.
      timezoneId: process.env.LOOK_ZONE ?? "America/Chicago",
    });
    if (cookie !== undefined)
      await context.addCookies([
        { name: "githost_session", value: cookie, url: base },
      ]);
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    const errors: string[] = [];
    page.on("pageerror", (e) => {
      if (!harmless(e)) errors.push(e.message);
    });
    return { context, page, errors };
  };

  const cookie = paths.length > 0 ? session(who) : undefined;
  for (const width of (opts.widths ?? "").split(",").map(Number))
    for (const theme of (opts.themes ?? "").split(",")) {
      const { context, page, errors } = await open(width, theme, cookie);
      for (const given of paths) {
        const slug = given.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "");
        const file = `${slug === "" ? "home" : slug}.${String(width)}.${theme}`;
        const what = `${given} at ${String(width)} in ${theme}`;
        errors.length = 0;
        try {
          const r = await page.goto(base + named(given), { waitUntil: "load" });
          // What arrives after load (islands, live parts) settles before the picture.
          await page.waitForTimeout(800);
          const wide = Number(
            await page.evaluate("document.documentElement.scrollWidth"),
          );
          // A long page's frame now and then comes back too narrow: once more, then it's a failure.
          const png = await capture(page, { full: true }).catch(() =>
            capture(page, { full: true }),
          );
          await keep(file, png);
          const status = r?.status() ?? 0;
          check(
            what,
            status < 400 && wide <= width && errors.length === 0,
            status < 400 && wide <= width && errors.length === 0
              ? undefined
              : { status, scrollWidth: wide, errors },
          );
        } catch (e) {
          check(what, false, e instanceof Error ? e.message : String(e));
        }
      }
      await context.close();
    }

  for (const walk of walks) {
    const mark = walks.length > 1 ? `${basename(walk, ".ts")}-` : "";
    const name = mark === "" ? "" : `${mark.slice(0, -1)}: `;
    const started = performance.now();
    let over = false;
    const says: Walk["check"] = (what, ok, saw) => {
      if (!over) check(`${name}${what}`, ok, saw);
    };
    let opened: Awaited<ReturnType<typeof open>> | undefined;
    let clock: NodeJS.Timeout | undefined;
    try {
      if (walks.length > 1) {
        await down();
        rmSync(state, { recursive: true, force: true });
        cpSync(seededState, state, { recursive: true });
        await up();
      }
      const module = (await import(
        pathToFileURL(resolve(root, walk)).href
      )) as {
        default: (w: Walk) => Promise<void>;
        as?: string;
        minutes?: number;
      };
      const limit = Math.max(WALK_MS, (module.minutes ?? 0) * 60_000);
      const cookie = session(module.as ?? who);
      const phone = process.env.LOOK_PHONE === "1";
      opened = await open(phone ? 390 : 1440, "light", cookie, 1, phone);
      const { context, page } = opened;
      page.on("pageerror", (e) => {
        if (!harmless(e)) says("no script error", false, e.message);
      });
      await Promise.race([
        module.default({
          page,
          context,
          base,
          seed,
          check: says,
          whileDown: async (change) => {
            await down();
            change(state);
            await up();
          },
          shot: async (file, full = false, of = page) => {
            const png = await capture(of, { full }).catch(() =>
              capture(of, { full }),
            );
            if (!over) await keep(`${mark}${file}`, png);
          },
          cut: async (file, path, { ready, ...part }) => {
            for (const width of windowsOf(part))
              for (const theme of ["light", "dark"]) {
                const view = await open(width, theme, cookie, SCALE);
                const what = `cut ${file} at ${String(width)} in ${theme}`;
                try {
                  await view.page.goto(base + named(path), {
                    waitUntil: "load",
                  });
                  await ready?.(view.page);
                  await view.page.waitForTimeout(800);
                  const png = await takePart(view.page, part, width);
                  if (over) return;
                  const webp = await webpOf(blank, png);
                  pictures.push({ file: fileOf(file, theme, width), webp });
                  if (dir !== "")
                    writeFileSync(join(dir, fileOf(file, theme, width)), webp);
                  says(what, true);
                } catch (e) {
                  says(what, false, e instanceof Error ? e.message : String(e));
                } finally {
                  await view.context.close();
                }
              }
          },
        }),
        new Promise<never>((_, fail) => {
          clock = setTimeout(() => {
            fail(new Error(`not done after ${String(limit / 60_000)} minutes`));
          }, limit);
        }),
      ]);
    } catch (e) {
      says(
        `the walk stopped at ${opened?.page.url() ?? "its start"}`,
        false,
        e instanceof Error ? e.message : String(e),
      );
      if (opened !== undefined)
        await Promise.race([
          capture(opened.page).then(
            (png) => keep(`${mark}walk-stopped`, png),
            () => undefined,
          ),
          // A page that hung may never give its picture.
          new Promise((done) => setTimeout(done, 30_000)),
        ]);
    } finally {
      // A walk cut off may still be going: nothing it does from here counts.
      over = true;
      clearTimeout(clock);
      await opened?.context.close().catch(() => undefined);
    }
    console.log(
      `look: ${walk} took ${((performance.now() - started) / 1000).toFixed(0)} s`,
    );
  }
  if (safari) await drawing.close();
  await browser.close();
} finally {
  await down();
}

for (const p of dir === "" ? pictures : [])
  for (const l of logged(p.file, p.webp)) console.log(l);
console.log(`look: ${String(pictures.length)} pictures, ${String(bad)} failed`);
// A pipe is written in the background: leave only once the log has the last picture.
await new Promise<void>((done) => {
  process.stdout.write("", () => {
    done();
  });
});
process.exit(bad === 0 ? 0 : 1);
