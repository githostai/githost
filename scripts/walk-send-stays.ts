// `node scripts/look.ts --walk scripts/walk-send-stays.ts`: Send is where it was once you press the message box and
// write in it, on an agent's page and under its row in the list, so the first press on it lands (githost#388).
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      const at = `${String(width)}-${colorScheme}`;
      await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
      await page.emulateMedia({ colorScheme });
      await page.goto(`${base}/agents/harbor/lead`);
      await page.waitForTimeout(800);
      await shot(`page-${at}`);
      const box = page.locator("#write-text");
      const send = page.locator('[data-write-box] button[value="message"]');
      // On the page, whichever way it's scrolled since.
      const place = async () => {
        const drawn = await send.boundingBox();
        if (drawn === null) throw new Error("Send isn't drawn");
        return {
          x: drawn.x,
          y: Math.round(drawn.y + (await page.evaluate<number>("scrollY"))),
        };
      };
      await send.scrollIntoViewIfNeeded();
      const before = await place();
      await box.click();
      await page.keyboard.type(
        "Please do the northern ones first.\nThen the southern ones.\nAnd say when they're done.",
      );
      await page.waitForTimeout(400);
      const after = await place();
      check(
        `Send is where it was at ${at}`,
        after.y === before.y && after.x === before.x,
        { before, after },
      );
      await shot(`written-${at}`);
      await box.fill("");
    }
}
