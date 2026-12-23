// A browser that goes back to a page it kept in memory, as people's do. One that Playwright starts never keeps any, so a
// walk of Back in it proves nothing: this one is started plainly, and connected to.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from "playwright-core";

const PORT = 9377;

async function connected(at: string): Promise<Browser> {
  for (let left = 30; ; left--)
    try {
      return await chromium.connectOverCDP(at);
    } catch (e) {
      if (left === 0) throw e;
      await new Promise((r) => setTimeout(r, 500));
    }
}

/** `use` with a page of such a browser, signed in as `as` is; the browser ends with it. */
export async function remembering(
  as: BrowserContext,
  use: (page: Page) => Promise<void>,
): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), "walk-back-"));
  const chrome = spawn(
    process.env["CHROME"] ?? "google-chrome",
    [
      "--headless=new",
      "--no-sandbox",
      "--no-first-run",
      `--user-data-dir=${folder}`,
      `--remote-debugging-port=${String(PORT)}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  try {
    const own = await connected(`http://127.0.0.1:${String(PORT)}`);
    const [context] = own.contexts();
    if (context === undefined) throw new Error("the browser has no window");
    await context.addCookies(await as.cookies());
    await use(await context.newPage());
  } finally {
    chrome.kill();
    await new Promise((r) => chrome.once("exit", r));
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Back, as the browser's button does. Playwright's own waits for a page to load, and one kept in memory doesn't. */
export const goBack = async (page: Page): Promise<void> => {
  await page.evaluate("void setTimeout(() => history.back(), 0)");
};
