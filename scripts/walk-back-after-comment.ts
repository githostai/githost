// Back, after a comment or a message to an agent is sent, doesn't offer the same words again (githost#388): the browser
// opens the page again and fills in what was typed. Words that weren't sent are still there.
//
//   node scripts/look.ts --walk scripts/walk-back-after-comment.ts
//
// Chrome never keeps these pages in memory, since they're marked not to be stored. Safari may, which this doesn't walk.
import type { Walk } from "./look.ts";

const SENT = "Sent once, and only once.";
const UNSENT = "Not sent yet, so it's still mine to finish.";

export default async function walk(w: Walk): Promise<void> {
  const { base, seed, page, shot, check } = w;
  await page.setViewportSize({ width: 390, height: 844 });
  /** As the browser's button does. */
  const back = async (): Promise<void> => {
    await page.evaluate("void setTimeout(() => history.back(), 0)");
    await page.waitForTimeout(2000);
  };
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
  ];
  for (const { name, at, form, text, send } of boxes) {
    const box = page.locator(text);
    const id = page.locator(`${form} input[name="sent_id"]`);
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
      `${name}: and back at the page it was typed on`,
      page.url() === at && (await box.inputValue()) === "",
      { box: await box.inputValue(), at: page.url() },
    );
    check(
      `${name}: what's written next is another`,
      (await id.inputValue()) !== first,
    );
    await box.scrollIntoViewIfNeeded();
    await shot(`back-${name}`);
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
}
