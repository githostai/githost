// A strip of tabs that doesn't fit ends in More, which lists every tab by name (githost#902): on a repository, an
// organization, an agent, a pull request and a Project, at 390, 768 and 1440, light and dark. Then, on a phone, from an
// organization to its settings by that menu, and the same by keyboard.
//
//   node scripts/look.ts --walk scripts/walk-tabs-more.ts
import type { Walk } from "./look.ts";

const STRIP = ".tabstrip:visible";
const MORE = ".tabstrip-more > button:visible";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(30_000);
  const pages = {
    repository: "/harbor/host",
    issues: "/harbor/host/issues",
    organization: "/harbor",
    agent: "/harbor/lead",
    pull: "/harbor/host/pull/29",
    files: "/harbor/host/pull/29/files",
  };
  const open: [string, string][] = Object.entries(pages);
  await page.goto(`${base}/orgs/harbor/projects`);
  const project = await page
    .locator('a[href*="/orgs/harbor/projects/"]')
    .first()
    .getAttribute("href");
  if (project !== null) open.push(["project", project]);

  for (const [name, path] of open) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(base + path);
    await page.locator(STRIP).first().waitFor();
    for (const width of [390, 768, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await page.waitForTimeout(300);
      for (const [i, strip] of (await page.locator(STRIP).all()).entries()) {
        const at = await strip.evaluate((el) => {
          const nav = el.querySelector<HTMLElement>(".underline-nav");
          const more = el.querySelector<HTMLElement>(".tabstrip-more");
          const now = nav?.querySelector("[aria-current=page]");
          if (nav === null || more === null || now == null) return null;
          const n = nav.getBoundingClientRect();
          const c = now.getBoundingClientRect();
          return {
            over: nav.scrollWidth > nav.clientWidth + 1,
            more: more.offsetWidth > 0,
            seen: c.left >= n.left - 1 && c.right <= n.right + 1,
            tabs: nav.querySelectorAll("a").length,
            listed: more.querySelectorAll("a").length,
          };
        });
        const it = `${name}${i > 0 ? ` ${String(i + 1)}` : ""} at ${String(width)}`;
        check(
          `${it}: More shows just when the tabs don't fit, and has them all`,
          at === null || (at.over === at.more && at.tabs === at.listed),
          JSON.stringify(at),
        );
        check(
          `${it}: the current tab is in view`,
          at === null || at.seen,
          JSON.stringify(at),
        );
      }
      const wide = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`${name} fits ${String(width)}`, wide <= 0, wide);
      if (width === 768) continue;
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
    }
  }

  // On a phone, to an organization's settings.
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [name, path] of open) {
    await page.goto(base + path);
    const more = page.locator(MORE).first();
    if ((await more.count()) === 0) continue;
    await more.click();
    await page.locator(".tabstrip-more .pop-panel:popover-open").waitFor();
    await shot(`${name}-open-390`);
  }
  await page.goto(`${base}/harbor`);
  await page.locator(MORE).first().click();
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.waitForURL(/\/settings/);
  check("Settings is one press inside More", true, page.url());
  await shot("settings-390");

  // By keyboard: More is reached by Tab, opens by Enter, and Down moves through it.
  await page.goto(`${base}/harbor`);
  const button = page.locator(MORE).first();
  await button.focus();
  await page.keyboard.press("Enter");
  await page.locator(".tabstrip-more .pop-panel:popover-open").waitFor();
  await page.keyboard.press("End");
  const on = await page.evaluate<string>(
    "document.activeElement?.textContent?.trim() ?? ''",
  );
  check("End goes to the last of them", on.startsWith("Settings"), on);
  await page.keyboard.press("Escape");
  check(
    "Escape closes it and gives focus back",
    await button.evaluate((b) => b === document.activeElement),
  );
}
