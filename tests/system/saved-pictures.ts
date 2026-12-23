// Pictures of what a person's deleted codespaces left to download, on their codespaces page (githost#925), for
// walk-codespace-keep.ts --unused: at 390 and 1440, light and dark, in Chrome, whose frames come from a DevTools screencast
// so the owner's display isn't held awake. Without $PROGRAM_BROWSER there are none, and it says so.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";

/** Each picture's file: the page, and the page as one is about to be deleted. */
export async function savedPictures(
  base: string,
  session: string,
  dir: string,
): Promise<readonly string[]> {
  const at = process.env.PROGRAM_BROWSER ?? "";
  if (at === "") return ["no PROGRAM_BROWSER, so none"];
  mkdirSync(dir, { recursive: true });
  const browser = await chromium.connectOverCDP(at);
  const made: string[] = [];
  try {
    for (const width of [1440, 390] as const)
      for (const scheme of ["light", "dark"] as const) {
        const context = await browser.newContext({
          viewport: { width, height: 900 },
          colorScheme: scheme,
        });
        await context.addCookies([
          { name: "githost_session", value: session, url: base },
        ]);
        const page = await context.newPage();
        for (const what of ["list", "delete"] as const) {
          await page.goto(base + "/codespaces", { waitUntil: "load" });
          if (what === "delete")
            await page
              .locator("#downloads a", { hasText: "Delete" })
              .first()
              .click();
          const cdp = await context.newCDPSession(page);
          const frame = new Promise<string>((resolve) => {
            cdp.on("Page.screencastFrame", (f) => {
              resolve(f.data);
            });
          });
          await cdp.send("Page.startScreencast", { format: "png" });
          const file = join(dir, `${what}-${String(width)}-${scheme}.png`);
          writeFileSync(file, Buffer.from(await frame, "base64"));
          await cdp.detach();
          made.push(file);
        }
        await context.close();
      }
  } finally {
    await browser.close();
  }
  return made;
}
