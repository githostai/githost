// Back, after a comment or a message to an agent is sent, doesn't offer the same words again (githost#388): the browser
// opens the page again and fills in what was typed. Words that weren't sent are still there. And Back leaves the
// page, however many were sent there, as Forward comes to the newest (githost#1045). A file's editor is left the same way
// once it's committed, though it was previewed first; left before that, what was typed is offered again.
//
//   node scripts/look.ts --walk scripts/walk-back-after-comment.ts
//
// Chrome can keep a page in memory when it was left by a link, though it's marked not to be stored, and reads it again
// when it was left by an address (page.goto). Each box is walked both ways, since a page that was kept runs nothing again
// but `pageshow`.
//
// A browser that Playwright starts never keeps a page, unlike the Chrome people have, so this starts one without that switch.
import { chromium } from "playwright-core";
import { env } from "./env.ts";
import type { Walk } from "./look.ts";

const SENT = "Sent once, and only once.";
const UNSENT = "Not sent yet, so it's still mine to finish.";

export default async function walk(w: Walk): Promise<void> {
  // A Chrome that was given ($PROGRAM_BROWSER) was started without the switch.
  if (env("PROGRAM_BROWSER") !== undefined) return steps(w);
  const browser = await chromium.launch({
    channel: "chrome",
    ignoreDefaultArgs: ["--disable-back-forward-cache"],
  });
  try {
    const context = await browser.newContext({
      storageState: await w.context.storageState(),
    });
    await steps({ ...w, context, page: await context.newPage() });
  } finally {
    await browser.close();
  }
}

async function steps(w: Walk): Promise<void> {
  const { base, seed, page, check } = w;
  const shot = (name: string): Promise<void> => w.shot(name, false, page);
  await page.setViewportSize({ width: 390, height: 844 });
  /** As the browser's button does. */
  const back = async (): Promise<void> => {
    await page.evaluate("void setTimeout(() => history.back(), 0)");
    await page.waitForTimeout(2000);
  };
  /** Leaves by the page's own link to Agents, as a person does: Chrome then keeps the page as it was left. */
  const follow = async (): Promise<void> => {
    await page.evaluate("window.__left = true");
    // Once this script has its answer: the page it runs in is about to go.
    await page.evaluate(
      `void setTimeout(() => document.querySelector('a[href="/agents"]').click(), 0)`,
    );
    await page.waitForURL(`${base}/agents`);
  };
  const kept = (): Promise<boolean> =>
    page.evaluate<boolean>("window.__left === true");
  const boxes = [
    {
      name: "comment",
      at: `${base}/harbor/host/issues/${String(seed.issues["floor"])}`,
      form: "form:has(#comment-body)",
      text: "#comment-body",
      send: 'button[value="comment"]',
    },
    {
      name: "message",
      at: `${base}/agents/harbor/floor-schema`,
      form: "[data-write-form]",
      text: "textarea[data-write]",
      send: 'button[name="action"]:visible',
    },
    {
      // Each is answered at the same address.
      name: "on Messages",
      at: `${base}/agents/harbor/floor-schema/messages`,
      form: "[data-write-form]",
      text: "textarea[data-write]",
      send: 'button[name="action"]:visible',
    },
  ];
  for (const { name, at, form, text, send } of boxes) {
    const box = page.locator(text);
    const id = page.locator(`${form} input[name="sent_id"]`);
    await page.goto(`${base}/repositories`);
    await page.goto(at);
    await box.fill(SENT);
    const first = await id.inputValue();
    await page.locator(`${form} ${send}`).first().click();
    await page.waitForURL(/done=/);
    check(`${name}: sent, the box is empty`, (await box.inputValue()) === "");
    // Two pages back, as somebody does who looked at something else first.
    await page.goto(`${base}/agents`);
    await back();
    check(`${name}: back once, too`, (await box.inputValue()) === "");
    await back();
    check(
      `${name}: back again leaves the page`,
      page.url() === `${base}/repositories`,
      page.url(),
    );
    await page.evaluate("void setTimeout(() => history.forward(), 0)");
    await page.waitForTimeout(2000);
    check(
      `${name}: and forward comes to it as it is now`,
      page.url().includes("done="),
      page.url(),
    );
    check(
      `${name}: what's written next is another`,
      (await id.inputValue()) !== first,
    );
    await box.scrollIntoViewIfNeeded();
    await shot(`back-${name}`);
    // The same by links alone, so that the page they come back to is the one they left.
    await page.goto(`${base}/repositories`);
    await page.goto(at);
    await box.fill(SENT);
    const second = await id.inputValue();
    await page.locator(`${form} ${send}`).first().click();
    await page.waitForURL(/done=/);
    await follow();
    await back();
    // Chrome doesn't keep a page marked not to be stored once its script has asked the network for something, as an
    // issue's does: Back reads that one again. An agent's page is kept.
    if (name === "message")
      check(
        `${name}: the browser kept the page it was sent from`,
        await kept(),
        // Chrome's own word on why it didn't.
        await page.evaluate(
          "performance.getEntriesByType('navigation')[0].notRestoredReasons?.reasons",
        ),
      );
    check(
      `${name}: by links, the box is empty and what's next is another`,
      (await box.inputValue()) === "" && (await id.inputValue()) !== second,
      await box.inputValue(),
    );
    // Two more, one after the other.
    for (const more of ["And a second.", "And a third."]) {
      const sent = await id.inputValue();
      await box.fill(more);
      await page.locator(`${form} ${send}`).first().click();
      await page.waitForFunction(
        `document.querySelector(${JSON.stringify(`${form} input[name="sent_id"]`)})?.value !== ${JSON.stringify(sent)}`,
      );
      await page.waitForLoadState();
    }
    await back();
    check(
      `${name}: after three, back leaves the page`,
      page.url() === `${base}/repositories`,
      page.url(),
    );
    await page.goto(at);
    await box.fill(UNSENT);
    await follow();
    await back();
    check(
      `${name}: by links, words that weren't sent are still there`,
      (await box.inputValue()) === UNSENT,
      await box.inputValue(),
    );
    await box.fill("");
    await box.fill(UNSENT);
    await page.goto(`${base}/agents`);
    await back();
    check(
      `${name}: words that weren't sent are still there`,
      (await box.inputValue()) === UNSENT,
      await box.inputValue(),
    );
    await box.fill("");
  }

  const text = page.locator("#fe-content");
  const preview = async (): Promise<void> => {
    await page.locator('button[name="view"][value="preview"]').first().click();
    await page
      .locator('button[value="preview"][aria-pressed="true"]')
      .first()
      .waitFor();
    await page.waitForLoadState();
  };
  const edit = async (): Promise<void> => {
    await page.goto(`${base}/repositories`);
    await page.goto(`${base}/harbor/host/edit?ref=main&path=README.md`);
  };
  await edit();
  await text.fill("# Not committed yet\n");
  await preview();
  await page.goto(`${base}/agents`);
  await back();
  check(
    "file: back to a preview is the editor again, with what was typed",
    page.url().includes("/edit") &&
      (await text.inputValue()) === "# Not committed yet\n",
    page.url(),
  );
  await shot("back-to-preview");
  for (const previews of [0, 1, 2]) {
    await edit();
    await text.fill(`# Seen ${String(previews)} times first\n`);
    for (let i = 0; i < previews; i++) await preview();
    await page.locator("[data-commit-go]").click();
    await page.waitForURL((u) => !u.pathname.endsWith("/edit"));
    await page.waitForLoadState();
    await page.waitForTimeout(500);
    await back();
    check(
      `file: committed after ${String(previews)} previews, back leaves the editor`,
      page.url() === `${base}/repositories`,
      page.url(),
    );
  }
}
