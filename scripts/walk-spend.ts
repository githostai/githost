// `SEED_SPEND_DAYS=26 node scripts/look.ts --walk scripts/walk-spend.ts`: from Home, somebody finds which of their
// agents spent the most, since when, and on what, and the rows add up to what they were told in all (githost#388).
import type { Walk } from "./look.ts";

export default async function walk({ page, base, shot, check }: Walk) {
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await page.goto(base);
      await shot(`home-${String(width)}-${colorScheme}`, true);
    }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(base);
  // The seed's last days cost several times the ones before: a usual day is one from before they rose.
  const card = (await page.locator("main").innerText()).replace(/\s+/g, " ");
  check(
    "Home says since when spending is high, or what a usual day was",
    /high since|usual/i.test(card),
    /.{0,120}(?:high since|usual).{0,120}/i.exec(card)?.[0] ?? card.slice(-600),
  );
  const high = page.locator("h1 a", { hasText: "the usual" });
  check("the heading's words on spending are a link", (await high.count()) > 0);
  if ((await high.count()) > 0) {
    await high.click();
    await page.waitForURL("**/agents/spend");
    await page.goto(base);
  }
  await page.getByRole("link", { name: "Which agents, and on what" }).click();
  await page.waitForURL("**/agents/spend");
  const dollars = (text: string): number =>
    Number(/\$([\d,.]+)/.exec(text)?.[1]?.replaceAll(",", "") ?? 0);
  for (const [name, link] of [
    ["week", "7 days"],
    ["month", "30 days"],
    ["today", "Today"],
  ] as const) {
    await page.getByRole("link", { name: link, exact: true }).click();
    await page.waitForLoadState();
    const total = dollars(await page.locator(".sp-big").innerText());
    check(`${name}: something was spent`, total > 0, total);
    for (const list of ["Which agents", "What it went to"]) {
      const rows = await page
        .getByRole("list", { name: list, exact: true })
        .locator('xpath=ancestor::*[contains(@class,"sp-rows")]')
        .locator(".sp-amt")
        .allTextContents();
      const sum = rows.reduce((n, r) => n + dollars(r), 0);
      // Each row is rounded for itself to a cent, and the total to a dollar from $1,000.
      check(
        `${name}, ${list}: the rows add up to the total`,
        Math.abs(sum - total) <= rows.length * 0.01 + 1,
        { sum, total },
      );
    }
    await shot(`spend-${name}`, true);
    await page.setViewportSize({ width: 390, height: 844 });
    const wide = Number(
      await page.evaluate("document.documentElement.scrollWidth"),
    );
    check(`${name}: fits a phone`, wide <= 390, wide);
    if (name !== "today") {
      const days = await page.locator(".sd-day").all();
      const bars = await Promise.all(
        days.map(async (d) => ({
          usd: dollars(await d.locator(".sr-only").innerText()),
          high: (await d.locator("i").boundingBox())?.height ?? 0,
        })),
      );
      const top = bars.reduce((a, b) => (b.usd > a.usd ? b : a));
      check(
        `${name}: a bar is as tall as its day's share of the most`,
        bars.every(
          (b) =>
            b.usd < top.usd * 0.05 ||
            Math.abs(b.high / top.high - b.usd / top.usd) < 0.03,
        ),
        bars.filter((b) => b.usd > top.usd / 3),
      );
    }
    await shot(`spend-${name}-phone`, true);
    await page.emulateMedia({ colorScheme: "dark" });
    await shot(`spend-${name}-phone-dark`, true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await shot(`spend-${name}-dark`, true);
    await page.emulateMedia({ colorScheme: "light" });
  }
}
