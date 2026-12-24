// Finding mods from a new repository's own page (githost#881): its Overview says there are none and leads to them, a card
// opens wherever it's pressed, one about what somebody outside does says that nobody can here, and once there are some,
// each row says what its last run did.
//
//   node scripts/look.ts --walk scripts/walk-find-mods.ts
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const four = async (name: string, path: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(base + path);
        await page.waitForTimeout(1500);
        const wide = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, wide <= 0, wide);
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.emulateMedia({ colorScheme: "light" });
  };
  const made = await fetch(`${base}/api/v3/user/repos`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${seed.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: "find-mods", private: true, auto_init: true }),
  });
  const { full_name: name } = (await made.json()) as { full_name: string };
  check("a new repository is made", made.status === 201, made.status);

  await four("overview", `/${name}`);
  const box = page.locator("section", {
    has: page.locator("#mods-here-h"),
  });
  check(
    "its Overview says there are no mods yet",
    (await box.innerText()).includes("None yet"),
  );
  await box.getByRole("link", { name: "Add a mod" }).click();
  await page.waitForURL(`**/${name}/mods`);
  await four("cards", `/${name}/mods`);
  // Low on the card, on its last line, where there's no title.
  const card = page.locator(".mod-card", { hasText: "Ask for more" });
  const at = await card.boundingBox();
  await card.click({
    position: { x: 40, y: Math.max((at?.height ?? 20) - 8, 1) },
  });
  await page.waitForURL("**/mods/ask-for-more");
  check(
    "a mod about somebody outside says that nobody can here",
    (await page.locator(".offer-facts").innerText()).includes(
      "This repository is private",
    ),
  );
  await four("private", `/${name}/mods/ask-for-more`);
  await four("rows", "/harbor/host/mods");
  console.log(
    "rows say: " +
      (await page.locator(".mod-facts").allInnerTexts())
        .join(" | ")
        .replace(/\s+/g, " "),
  );
}
