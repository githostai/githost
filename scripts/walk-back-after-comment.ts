// Back, after a comment is posted, doesn't offer the same words again (githost#388): the browser puts a page back as it
// was left, words and all. Words that weren't sent are still there.
//
//   node scripts/look.ts --walk scripts/walk-back-after-comment.ts
import { chromium, type Page } from "playwright-core";
import type { Walk } from "./look.ts";

const SENT = "Posted once, and only once.";
const UNSENT = "Not sent yet, so it's still mine to finish.";

export default async function walk(w: Walk): Promise<void> {
  const { base, seed, shot, check } = w;
  const issue = `${base}/harbor/host/issues/${String(seed.issues["floor"])}`;
  // Playwright turns off the memory a browser goes back from, so this one is started with it on. The walk's own page
  // is the other case: a page read again, whose words the browser fills in itself.
  const own = await chromium.launch({
    channel: "chrome",
    ignoreDefaultArgs: ["--disable-back-forward-cache"],
  });
  try {
    const context = await own.newContext({
      storageState: await w.context.storageState(),
      viewport: { width: 390, height: 844 },
    });
    const remembering = await context.newPage();
    const back = async (page: Page, name: string): Promise<void> => {
      const box = page.locator("#comment-body");
      const id = page.locator('form:has(#comment-body) input[name="sent_id"]');
      const posted = page.locator(".markdown-body", { hasText: SENT });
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
      await page.goBack({ waitUntil: "commit" });
      await page.waitForTimeout(1500);
      check(`${name}: how the page came back`, true, {
        fromMemory: await page.evaluate("window.wasHere === true"),
        at: page.url(),
      });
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
      await page.goBack({ waitUntil: "commit" });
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

    const agent = `${base}/harbor/floor-schema`;
    await remembering.goto(agent);
    const text = remembering.locator("textarea[data-write]").first();
    if (!(await text.isVisible()))
      await remembering.locator("[data-write-open]").first().click();
    await text.fill(SENT);
    await remembering
      .locator("[data-write-form] button[name=action]:visible")
      .first()
      .click();
    await remembering.waitForURL(/done=/);
    await remembering.goBack({ waitUntil: "commit" });
    await remembering.waitForTimeout(1500);
    check(
      "a message to an agent isn't offered again either",
      (await text.inputValue()) === "",
      { box: await text.inputValue(), at: remembering.url() },
    );
    await shot("back-agent", false, remembering);
  } finally {
    await own.close();
  }
}
