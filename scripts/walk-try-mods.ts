// Trying the mods a repository already has, each from its own row (githost#881): what it would do is said under the
// row, on the screen, by keyboard and on a phone, and so is what a trial leaves out.
//
//   node scripts/look.ts --walk scripts/walk-try-mods.ts
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(30_000);
  const mods = `${base}/harbor/host/mods`;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(mods);
  await shot("mods-1440-light");
  const files = await page.evaluate<string[]>(
    `[...document.querySelectorAll(".mod-file")].map((r) => r.id.replace(/^mod-/, ""))`,
  );
  check("there are mods to try", files.length > 1, files);
  for (const [i, file] of files.entries()) {
    const dark = i % 2 === 1;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: dark ? "dark" : "light" });
    await page.goto(mods);
    const row = page.locator(`[id="mod-${file}"]`);
    const press = row.getByRole("link", { name: /^Try / });
    check(`${file} has one Try it`, (await press.count()) === 1);
    await press.focus();
    await page.keyboard.press("Enter");
    await page.waitForURL((u) => u.searchParams.get("try") === file);
    const panel = row.locator(".mod-file-try");
    await panel.locator(".tried").waitFor();
    await page.waitForTimeout(500);
    const top = (await panel.boundingBox())?.y ?? -1;
    check(`${file}'s trial is on the screen`, top >= 0 && top < 700, top);
    const says = (await panel.innerText()).replace(/\s+/g, " ");
    console.log(`${file} says: ${says}`);
    check(`${file} could be tried`, !says.includes("What went wrong"), says);
    check(
      `${file}'s row still leads to Take out`,
      (await row.getByRole("link", { name: /^Take out / }).count()) === 1,
    );
    await shot(`${file}-1440-${dark ? "dark" : "light"}`);
    await page.setViewportSize({ width: 390, height: 844 });
    await row.scrollIntoViewIfNeeded();
    const wide = await page.evaluate<number>(
      "document.documentElement.scrollWidth - innerWidth",
    );
    check(`${file}'s trial fits a phone`, wide <= 0, wide);
    await page.evaluate(
      `document.querySelector(".mod-file-try").scrollIntoView({ block: "start" })`,
    );
    await shot(`${file}-390-${dark ? "dark" : "light"}`);
  }
  // Closing it comes back to the same row.
  await page.locator(".mod-file-try a", { hasText: "Close" }).click();
  await page.waitForURL((u) => !u.searchParams.has("try") && u.hash !== "");
  check(
    "Close puts the trial away",
    (await page.locator(".mod-file-try").count()) === 0,
  );
}
