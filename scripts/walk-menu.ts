// The menu on a phone names Home first, and marks where you are (githost#388).
//
//   node scripts/look.ts --walk scripts/walk-menu.ts
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  const list = page.locator(".drawer .nav-list a");
  for (const colorScheme of ["light", "dark"] as const) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme });
    await page.goto(`${base}/agents`);
    await page.getByRole("button", { name: "Open navigation" }).click();
    await list.first().waitFor();
    await page.waitForTimeout(500);
    const names = (await list.allInnerTexts()).map((t) => t.trim());
    check("Home is first in the menu", names[0] === "Home", names);
    await shot(`menu-390-${colorScheme}`);
    await list.first().click();
    await page.waitForURL(`${base}/`);
    await page.getByRole("button", { name: "Open navigation" }).click();
    check(
      "on Home, Home is marked",
      (await list.first().getAttribute("aria-current")) === "page",
    );
  }
}
