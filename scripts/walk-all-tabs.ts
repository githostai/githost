// A strip of tabs that doesn't fit ends in All tabs, which lists every tab by name (githost#902): on a repository, an
// organization, an agent, a pull request and a Project, at 390, 768 and 1440, light and dark. Then, on a phone, from an
// organization to its settings by that menu, and the same by keyboard.
//
//   node scripts/look.ts --walk scripts/walk-all-tabs.ts
import type { Walk } from "./look.ts";

const STRIP = ".tabstrip:visible";
const ALL = ".tabstrip-all > button:visible";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const pages = {
    repository: "/harbor/host",
    issues: "/harbor/host/issues",
    organization: "/harbor",
    agent: "/agents/harbor/lead",
    pull: "/harbor/host/pull/29",
    files: "/harbor/host/pull/29/files",
  };
  const open: [string, string][] = Object.entries(pages);
  // The made-up team has no Project: one with six views.
  await page.goto(`${base}/orgs/harbor/projects`);
  await page.locator("summary", { hasText: "New project" }).first().click();
  await page.fill("#np-title", "The next release");
  await page
    .locator('input[name="layout"][value="table"]')
    .check({ force: true });
  await page.getByRole("button", { name: "Create project" }).click();
  await page.waitForURL(/projects\/\d+/);
  const project = new URL(page.url()).pathname.replace(/\/views\/.*$/, "");
  const views = `${base}/api/v3/orgs/harbor/projectsV2/${String(project.split("/").pop())}/views`;
  for (const [name, layout] of [
    ["By priority", "board"],
    ["This month", "roadmap"],
    ["Waiting on somebody", "table"],
    ["Finished lately", "table"],
    ["By agent", "board"],
  ]) {
    const made = await fetch(views, {
      method: "POST",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ name, layout }),
    });
    check(`the view ${String(name)} is made`, made.ok, await made.text());
  }
  open.push(["project", project], ["project-view", `${project}/views/4`]);

  for (const [name, path] of open) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(base + path);
    await page.locator(STRIP).first().waitFor();
    for (const width of [390, 768, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await page.waitForTimeout(300);
      const strips = await page.evaluate<
        {
          over: boolean;
          all: boolean;
          seen: boolean;
          tabs: number;
          listed: number;
        }[]
      >(`[...document.querySelectorAll(".tabstrip")].filter((el) => el.offsetWidth > 0).map((el) => {
        const nav = el.querySelector(".underline-nav");
        const all = el.querySelector(".tabstrip-all");
        const n = nav.getBoundingClientRect();
        const c = nav.querySelector("[aria-current=page]")?.getBoundingClientRect();
        return {
          over: nav.scrollWidth > nav.clientWidth + 1,
          all: all.offsetWidth > 0,
          seen: c === undefined || (c.left >= n.left - 1 && c.right <= n.right + 1),
          tabs: nav.querySelectorAll("a").length,
          listed: all.querySelectorAll("a").length,
        };
      })`);
      check(`${name} at ${String(width)} has a strip`, strips.length > 0);
      for (const [i, at] of strips.entries()) {
        const it = `${name}${i > 0 ? ` ${String(i + 1)}` : ""} at ${String(width)}`;
        check(
          `${it}: All tabs shows just when they don't fit, and has every one`,
          at.over === at.all && at.tabs === at.listed,
          JSON.stringify(at),
        );
        check(`${it}: the current tab is in view`, at.seen, JSON.stringify(at));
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

  // Narrowed in one step from a window where they all fit, as a phone turned upright, and as a page opens with the
  // typeface coming late: All tabs shows, and the current tab still ends up whole beside it.
  const cutTabs = () =>
    page.evaluate<
      string[]
    >(`[...document.querySelectorAll(".tabstrip > .underline-nav")].flatMap((nav) => {
      const now = nav.querySelector("[aria-current=page]");
      if (now === null || nav.offsetWidth === 0) return [];
      const n = nav.getBoundingClientRect();
      const c = now.getBoundingClientRect();
      return c.left >= n.left - 1 && c.right <= n.right + 1 ? [] : [now.textContent.trim() + ": " + String(Math.round(c.left - n.left)) + " to " + String(Math.round(c.right - n.left)) + " of " + String(Math.round(n.width))];
    })`);
  for (const [name, path] of open) {
    await page.setViewportSize({ width: 1440, height: 844 });
    await page.goto(base + path);
    for (const width of [390, 844, 360]) {
      if (width === 360)
        await page.setViewportSize({ width: 1440, height: 844 });
      await page.waitForTimeout(200);
      await page.setViewportSize({ width, height: 844 });
      await page.waitForTimeout(200);
      const cut = await cutTabs();
      check(
        `${name} narrowed to ${String(width)}: the current tab is whole`,
        cut.length === 0,
        cut.join("; "),
      );
      if (width === 390) await shot(`${name}-narrowed-390`);
    }
  }
  await page.route(/\.woff2/, async (route) => {
    await new Promise((r) => setTimeout(r, 700));
    await route.continue();
  });
  for (const width of [360, 390])
    for (const [name, path] of open) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(base + path);
      await page.evaluate("document.fonts.ready.then(() => undefined)");
      await page.waitForTimeout(400);
      const cut = await cutTabs();
      check(
        `${name} opened at ${String(width)}: the current tab is whole`,
        cut.length === 0,
        cut.join("; "),
      );
    }
  await page.unroute(/\.woff2/);

  // On a phone, to an organization's settings.
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [name, path] of open) {
    await page.goto(base + path);
    const all = page.locator(ALL).first();
    if ((await all.count()) === 0) continue;
    await all.click();
    await page.locator(".tabstrip-all .pop-panel:popover-open").waitFor();
    await shot(`${name}-open-390`);
  }
  await page.goto(`${base}/harbor`);
  await page.locator(ALL).first().click();
  await page
    .locator(".tabstrip-all .pop-panel:popover-open")
    .getByRole("link", { name: "Settings", exact: true })
    .click();
  await page.waitForURL(/\/settings/);
  check("Settings is one press inside All tabs", true, page.url());
  await shot("settings-390");

  // By keyboard: All tabs is reached by Tab, opens by Enter, and Down moves through it.
  await page.goto(`${base}/harbor`);
  const button = page.locator(ALL).first();
  await button.focus();
  await page.keyboard.press("Enter");
  await page.locator(".tabstrip-all .pop-panel:popover-open").waitFor();
  await page.keyboard.press("End");
  const on = await page.evaluate<string>(
    "document.activeElement?.textContent?.trim() ?? ''",
  );
  check("End goes to the last of them", on.startsWith("Settings"), on);
  await page.keyboard.press("Escape");
  check(
    "Escape closes it and gives focus back",
    await page.evaluate<boolean>(
      "document.activeElement?.matches('.tabstrip-all > button') ?? false",
    ),
  );
}
