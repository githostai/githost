// Somebody has an agent's name and wants its page, in a team of about 200 (githost#922): by the header's search box, by
// Search on a phone, and by the box on Agents and on Who started whom, with a pointer and with the keyboard alone.
//
//   SEED_ACCESS=1 node scripts/look.ts --walk scripts/walk-find-agent.ts
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(30_000);
  const names = page.locator("main .said-row .sr-name");
  const nine = `${base}/agents/harbor/box-trial-9`;
  const four = async (name: string, path: string): Promise<void> => {
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(base + path);
        const wide = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, wide <= 0, wide);
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
    await page.emulateMedia({ colorScheme: "light" });
  };

  // The header's box, by the keyboard alone: "/" goes to it.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(base);
  await page.keyboard.press("/");
  await page.keyboard.type("box-trial-9");
  await page.keyboard.press("Enter");
  await page.waitForURL(/\/search/);
  check(
    "Search: the whole name comes first",
    (await names.first().innerText()) === "box-trial-9",
    await names.allInnerTexts(),
  );
  await names.first().press("Enter");
  await page.waitForURL(nine);

  await four("search-name", "/search?q=box-trial-9");
  await four("search-part", "/search?q=box");
  check(
    "Search: a few, and the way to the rest",
    (await names.count()) === 3,
    await names.allInnerTexts(),
  );
  const rest = await page.locator(".se-all a").innerText();
  await page.locator(".se-all a").click();
  await page.waitForURL(/\/agents\/find/);
  const all = await names.allInnerTexts();
  check(
    "the rest are there, in counting order",
    all.length >= 14 &&
      all.indexOf("box-trial-9") < all.indexOf("box-trial-10"),
    all,
  );

  check(
    "and Search said how many",
    rest === `All ${String(all.length)} agents with “box” in their name`,
    rest,
  );

  // On a phone, from the menu's Search, with the name as it's said.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(base);
  await page.locator("a.search-link").click();
  await page.locator("#q").fill("Box Trial 9");
  await page.locator("#q").press("Enter");
  check(
    "Search: a name said with spaces",
    (await names.first().innerText()) === "box-trial-9",
    await names.allInnerTexts(),
  );
  await page.goto(`${base}/search?q=host`);
  check(
    "Search: repositories are still found",
    (await page.locator(".sr-title").count()) > 0,
  );

  for (const from of ["/agents", "/agents/tree", "/orgs/harbor/agents"]) {
    await page.goto(base + from);
    await page.locator("#find-agent").fill("trial-9");
    await page.locator("#find-agent").press("Enter");
    await page.waitForURL(/\/agents\/find/);
    check(
      `${from}: finds it`,
      (await names.first().innerText()) === "box-trial-9",
      await names.allInnerTexts(),
    );
  }
  await names.first().click();
  await page.waitForURL(nine);

  await four("agents", "/agents");
  await four("tree", "/agents/tree");
  await four("find", "/agents/find?name=box");
  await four("find-none", "/agents/find?name=zzz");
  await four("find-start", "/agents/find");
}
