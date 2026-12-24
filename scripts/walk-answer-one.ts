// From Home, Answer on a question an agent asked in a message (githost/githost#955): its page quotes that question above
// the box, as one agent may have asked several, and what's sent answers that one. runner-cloud asks mara in the seed.
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(30_000);
  await page.goto(base + "/");
  const answer = page.locator('a[href*="?answer="]').first();
  await answer.waitFor();
  await shot("home");
  await answer.click();
  const box = page.locator("[data-write-box]");
  await box.waitFor();
  await page.waitForTimeout(800);
  await shot("box");
  const asked = box.locator(".write-asked");
  check(
    "the question stands above the box",
    ((await asked.textContent()) ?? "").includes("Shall I fund it?"),
  );
  const [quote, words] = [
    await asked.boundingBox(),
    await box.locator("textarea").boundingBox(),
  ];
  const tall = page.viewportSize()?.height ?? 0;
  check(
    "both are in view as the page opens",
    quote !== null &&
      words !== null &&
      quote.y >= 0 &&
      words.y + words.height <= tall,
  );
  await box.locator("textarea").fill("Yes, please.");
  await box.getByRole("button", { name: "Send", exact: true }).click();
  await page.waitForURL(/done=/);
  await page.waitForTimeout(800);
  await shot("sent");
  check(
    "once sent, the box is for anything again",
    (await page.locator(".write-asked").count()) === 0,
  );
  await page.goto(base + "/");
  check(
    "Home asks it no more",
    (await page.locator('a[href*="?answer="]').count()) === 0,
  );
}
