// Back, after a comment is posted, doesn't offer the same words again (githost#388): the browser puts a page back as it
// was left, words and all. Words that weren't sent are still there.
//
//   node scripts/look.ts --walk scripts/walk-back-after-comment.ts
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import type { Walk } from "./look.ts";

const SENT = "Posted once, and only once.";
const UNSENT = "Not sent yet, so it's still mine to finish.";

/** As its button does. Playwright's own waits for a page to load, and one kept in memory doesn't. */
const goBack = async (page: Page): Promise<void> => {
  await page.evaluate("void setTimeout(() => history.back(), 0)");
};

/** The browser at `at`, once it answers. */
async function connected(at: string): Promise<Browser> {
  for (let left = 30; ; left--)
    try {
      return await chromium.connectOverCDP(at);
    } catch (e) {
      if (left === 0) throw e;
      await new Promise((r) => setTimeout(r, 500));
    }
}

export default async function walk(w: Walk): Promise<void> {
  const { base, seed, shot, check } = w;
  const issue = `${base}/harbor/host/issues/${String(seed.issues["floor"])}`;
  // Started by Playwright, a browser never goes back to a page it kept in memory; started plainly and connected to, it
  // does. The walk's own page is the other case: a page read again, whose words the browser may fill in itself.
  const folder = mkdtempSync(join(tmpdir(), "walk-back-"));
  const chrome = spawn(
    process.env["CHROME"] ?? "google-chrome",
    [
      "--headless=new",
      "--no-sandbox",
      "--no-first-run",
      `--user-data-dir=${folder}`,
      "--remote-debugging-port=9377",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  try {
    const own = await connected("http://127.0.0.1:9377");
    const [context] = own.contexts();
    if (context === undefined) throw new Error("the browser has no window");
    await context.addCookies(await w.context.cookies());
    const remembering = await context.newPage();
    await remembering.setViewportSize({ width: 390, height: 844 });
    const back = async (page: Page, name: string): Promise<void> => {
      const box = page.locator("#comment-body");
      const id = page.locator('form:has(#comment-body) input[name="sent_id"]');
      const posted = page.locator(".comment-body", { hasText: SENT });
      await page.goto(issue);
      const before = await posted.count();
      await page.evaluate("window.wasHere = true");
      await box.fill(SENT);
      const first = await id.inputValue();
      await page.getByRole("button", { name: "Comment", exact: true }).click();
      await page.waitForURL(/done=|#/);
      await posted.nth(before).waitFor();
      check(
        `${name}: posted, the box is empty`,
        (await box.inputValue()) === "",
      );
      await goBack(page);
      await page.waitForTimeout(1500);
      check(`${name}: how the page came back`, true, {
        fromMemory: await page.evaluate("window.wasHere === true"),
        at: page.url(),
        why: await page.evaluate(
          "JSON.stringify(performance.getEntriesByType('navigation')[0].notRestoredReasons ?? null)",
        ),
      });
      if (name === "remembered")
        check(
          "the browser had kept the page",
          (await page.evaluate("window.wasHere === true")) === true,
        );
      check(
        `${name}: after Back it's still empty`,
        (await box.inputValue()) === "",
        await box.inputValue(),
      );
      check(
        `${name}: and what's written next is another comment`,
        (await id.inputValue()) !== first,
      );
      await box.scrollIntoViewIfNeeded();
      await shot(`back-${name}`, false, page);
      await box.fill(UNSENT);
      await page.goto(`${base}/agents`);
      await goBack(page);
      await page.waitForTimeout(1500);
      check(
        `${name}: words that weren't sent are still there`,
        (await box.inputValue()) === UNSENT,
        await box.inputValue(),
      );
      await box.fill("");
    };
    await back(remembering, "remembered");
    await w.page.setViewportSize({ width: 390, height: 844 });
    await back(w.page, "read-again");

    const agent = `${base}/agents/harbor/floor-schema`;
    await remembering.goto(agent);
    const text = remembering.locator("textarea[data-write]").first();
    await text.fill(SENT);
    await remembering
      .locator("[data-write-form] button[name=action]:visible")
      .first()
      .click();
    await remembering.waitForURL(/done=/);
    await goBack(remembering);
    await remembering.waitForTimeout(1500);
    check(
      "a message to an agent isn't offered again either",
      (await text.inputValue()) === "",
      { box: await text.inputValue(), at: remembering.url() },
    );
    await shot("back-agent", false, remembering);
  } finally {
    chrome.kill();
    await new Promise((r) => chrome.once("exit", r));
    rmSync(folder, { recursive: true, force: true });
  }
}
