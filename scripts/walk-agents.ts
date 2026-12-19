// Use /agents as mara does after a night away (`node scripts/look.ts --walk scripts/walk-agents.ts`).
import type { Walk } from "./look.ts";

export default async function walk({ page, base, shot, check }: Walk) {
  for (const width of [1440, 390]) {
    const at = `${String(width)}:`;
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.goto(`${base}/agents`);
    const rows = page.locator(".said-row");
    check(
      `${at} a page of agents`,
      (await rows.count()) > 20,
      await rows.count(),
    );

    // A long status opens whole, and closes again.
    const long = rows.filter({ has: page.locator(".sr-all") }).first();
    const rest = long.locator(".sr-rest");
    const closed = (await rest.boundingBox())?.height ?? 0;
    await long.locator(".sr-all summary").click();
    const opened = (await rest.boundingBox())?.height ?? 0;
    check(`${at} Show all opens it`, opened > closed, [closed, opened]);
    await shot(`open-${String(width)}`);
    await long.locator(".sr-all summary").click();
    check(
      `${at} Show less closes it`,
      (await rest.boundingBox())?.height === closed,
    );

    // A stop named at the top leads to its row or its list.
    const top = page.locator(".ags-stops a");
    check(
      `${at} stops named at the top`,
      (await top.count()) > 0,
      await page.locator(".ags-stops").allInnerTexts(),
    );

    // From far down the list to the issue a status names, and back to the same place.
    const link = page.locator(".status-links a:visible").nth(12);
    await link.scrollIntoViewIfNeeded();
    const name = await link.innerText();
    const was = await page.evaluate("scrollY");
    await Promise.all([
      page.waitForURL((u) => u.pathname !== "/agents"),
      link.click(),
    ]);
    check(
      `${at} the link opens what it names`,
      /\/(issues|pull)\/|:issues/.test(page.url()),
      [
        name,
        new URL(page.url()).pathname,
        await page.locator("h1").first().innerText(),
      ],
    );
    await page.goBack();
    await page.waitForTimeout(500);
    const now = await page.evaluate("scrollY");
    check(
      `${at} Back returns to the place`,
      Math.abs(Number(now) - Number(was)) < 40,
      [was, now],
    );

    // Older statuses, then what one names, and back to that page.
    const newest = await rows.first().getAttribute("id");
    await page.locator('nav[aria-label="Older statuses"] a').last().click();
    await page.waitForURL((u) => u.searchParams.has("before"));
    check(
      `${at} Older shows other agents`,
      (await rows.first().getAttribute("id")) !== newest,
      await page.locator(".ags-day").allInnerTexts(),
    );
    await shot(`older-${String(width)}`);
    const older = page.url();
    const named = page.locator(".status-links a:visible").first();
    if ((await named.count()) > 0) {
      await named.click();
      await page.waitForURL((u) => u.pathname !== "/agents");
      await page.goBack();
      check(`${at} and Back to that page`, page.url() === older, page.url());
    }

    // What to do about a stop.
    await page.goto(`${base}/agents`);
    const act = page.locator(".sr-act").first();
    check(`${at} a stop offers what to do`, (await act.count()) > 0);
    if ((await act.count()) > 0) {
      const says = await act.innerText();
      await act.click();
      await page.waitForURL((u) => u.pathname !== "/agents");
      check(
        `${at} "${says}" opens its form`,
        (await page.locator("main form").count()) > 0,
        page.url().slice(base.length),
      );
      await shot(`act-${String(width)}`);
    }
  }
}
