// `node scripts/look.ts --walk scripts/walk-org-name.ts`: an owner changes what their organization is called, sees it
// on its page, and clears it again (githost#916).
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(30_000);
  const main = page.locator("main");
  const at = `${base}/orgs/harbor/settings`;
  const save = async (name: string): Promise<void> => {
    await page.goto(at);
    await page.fill("#org-name", name);
    await Promise.all([
      page.waitForURL(/done=/),
      main.locator("form:has(#org-name) button").click(),
    ]);
  };
  await save("The Harbor Office");
  check(
    "it's saved",
    (await main.innerText()).includes("The display name is saved."),
  );
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await shot(`org-name-${String(width)}-${colorScheme}`, true);
      const over = await page.evaluate(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`it fits ${String(width)}`, Number(over) <= 0, over);
    }
  // The directory hears of it a moment later.
  const named = async (): Promise<boolean> => {
    await page.goto(`${base}/harbor`);
    return (await page.locator("body").innerText()).includes(
      "The Harbor Office",
    );
  };
  let seen = false;
  for (let i = 0; i < 10 && !seen; i++) {
    seen = await named();
    if (!seen) await page.waitForTimeout(500);
  }
  check("its page has the name", seen);
  await shot("org-page", false);
  await save("");
  check(
    "it's cleared",
    (await main.innerText()).includes("The display name is cleared."),
  );
  check("and empty", (await page.inputValue("#org-name")) === "");
  for (let i = 0; i < 10 && seen; i++) {
    seen = await named();
    if (seen) await page.waitForTimeout(500);
  }
  check("its page goes by its login again", !seen);
}
