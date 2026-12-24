// Somebody who makes or changes a file on githost's page is told it's in, where, and how to get back to the files,
// whatever kind of file it was (githost#881). A web page opens running, and on a phone that covers everything else.
//
//   node scripts/look.ts --walk scripts/walk-new-file.ts
import type { Walk } from "./look.ts";

export const minutes = 15;

const HTML =
  "<!doctype html><title>Tides</title><h1>High water at noon</h1><p>Bring boots.</p>";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const make = async (
    folder: string,
    name: string,
    text: string,
  ): Promise<void> => {
    await page.goto(
      `${base}/harbor/host/edit?new=1&ref=main${folder === "" ? "" : `&path=${folder}`}`,
    );
    await page.locator("input[name=name]").first().fill(name);
    const box = page.locator("textarea[name=content]");
    if (await box.isVisible()) await box.fill(text);
    else {
      await page.locator(".cm-content").click();
      await page.keyboard.insertText(text);
    }
    await page
      .getByRole("button", { name: /^Commit/ })
      .last()
      .click();
    await page.waitForURL(/\/blob\?/);
    await page.waitForTimeout(1_500);
  };
  let made = 0;
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const)
      for (const [folder, ext, text] of [
        ["", "html", HTML],
        ["pages", "html", HTML],
        ["", "md", "# Boots\n\nBring them.\n"],
        ["pages", "txt", "Bring boots.\n"],
      ] as const) {
        const said = `${folder === "" ? "root" : folder}-${ext}-${String(width)}-${colorScheme}`;
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        const name = `tides-${String(made++)}.${ext}`;
        await make(folder, name, text);
        const note = page.locator(".flash:visible");
        check(`${said}: said once`, (await note.count()) === 1);
        const words = (await note.first().innerText()).replace(/\s+/g, " ");
        const path = folder === "" ? name : `${folder}/${name}`;
        check(
          `${said}: names the file and its branch`,
          words.includes(`Committed ${path} to main, as `),
          words,
        );
        const files = note.first().getByRole("link", { name: /^See .*files/ });
        check(`${said}: links to the files`, (await files.count()) === 1);
        check(
          `${said}: the focus is on it`,
          await page.evaluate<boolean>(
            "document.activeElement?.closest('.flash, .rp-done') !== null",
          ),
        );
        check(
          `${said}: fits`,
          await page.evaluate<boolean>(
            "document.documentElement.scrollWidth <= innerWidth",
          ),
        );
        await shot(said);
        const listed = async (how: string): Promise<void> => {
          await page.waitForURL(/\/tree(?:\?|$)|\/harbor\/host\/?(?:\?|$)/);
          check(
            `${said}: ${how} leads to the files, with it there`,
            (await page.getByRole("link", { name, exact: true }).count()) > 0,
            page.url(),
          );
        };
        if (ext === "md") {
          // The browser's own Back, a swipe on a phone: past the form, to where they were before it.
          await page.goBack();
          await page.waitForTimeout(2_000);
          check(
            `${said}: Back passes over the form`,
            !page.url().includes("/edit?"),
            page.url(),
          );
          await page.goForward();
          await page.waitForTimeout(2_000);
          check(
            `${said}: and Forward comes back to the file, its notice whole`,
            page.url().includes("/blob?") && (await files.count()) === 1,
            page.url(),
          );
        }
        if (width === 390 && ext === "html") {
          await page.locator("[data-back]").click();
          await listed("the arrow");
          await page.goBack();
          await page.waitForTimeout(1_000);
          const close = page.locator("[data-done-close]");
          if (await close.isVisible()) {
            await close.click();
            check(`${said}: closes`, (await note.count()) === 0);
            await shot(`${said}-closed`);
          } else check(`${said}: still said after going back`, false);
        } else {
          await files.click();
          await listed("its link");
        }
      }
}
