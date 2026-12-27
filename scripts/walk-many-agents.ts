// Somebody who answers for many agents sees who's in charge of what, what's stuck in each team, and why a branch is
// failing, on a phone and at a desk (githost/githost#1130). On the phone in Safari's engine, where $PROGRAM_WEBKIT is set.
//
//   SEED_MORNING=1 SEED_SPEND_DAYS=26 SEED_TRIALS=0 SEED_TAIL=8 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-many-agents.ts
import { type Locator, type Page, webkit } from "playwright-core";
import type { Walk } from "./look.ts";

export const minutes = 10;
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

async function look(w: Walk, page: Page, at: string): Promise<void> {
  const { base, check } = w;
  const press = (what: Locator): Promise<void> =>
    at === "phone" ? what.tap() : what.click();
  const fits = async (what: string): Promise<void> => {
    const over = await page.evaluate<number>(
      "document.documentElement.scrollWidth - innerWidth",
    );
    check(`${at}, ${what}: the page fits`, over <= 0, over);
  };
  const shot = async (name: string): Promise<void> => {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await w.shot(`${name}-${at}-${colorScheme}`, true, page);
    }
    await page.emulateMedia({ colorScheme: "light" });
  };
  await page.goto(`${base}/agents/tree`);
  const sum = flat(await page.locator(".tr-sum").innerText());
  check(
    `${at}: who started whom opens on the organization, where nearly all of them are`,
    Number(/\d+/.exec(sum)?.[0]) > 40,
    sum,
  );
  const tall = await page.evaluate<number>(
    "document.documentElement.scrollHeight / innerHeight",
  );
  console.log(`${at}: ${tall.toFixed(1)} screens`);
  const jobs = (await page.locator(".at-job:visible").allInnerTexts()).map(
    flat,
  );
  check(
    `${at}: each lead has what it was asked for`,
    jobs.some((j) => j.includes("Make every page load faster")),
    jobs,
  );
  await fits("who started whom");
  await shot("tree");
  const team = page.locator("details", {
    has: page.locator('a[href="/agents/harbor/issues-cold"]'),
  });
  const line = flat(await team.locator("> summary").innerText());
  check(
    `${at}: a team's line says that somebody in it is stuck, which its lead doesn't`,
    / below it.* stuck$/.test(line),
    line,
  );
  await press(team.locator("> summary"));
  check(
    `${at}: and it opens on who that is`,
    await page
      .locator('a.at-name[href="/agents/harbor/issues-cold"]')
      .isVisible(),
  );
  await shot("tree-open");

  await page.goto(`${base}/`);
  await press(page.getByRole("link", { name: "See why" }).first());
  await page.waitForURL(/\/commit\//);
  const why = page.locator(".ch-failed");
  const box = await why.boundingBox();
  check(
    `${at}: See why shows why, on the first screen`,
    box !== null &&
      box.y + box.height < (await page.evaluate<number>("innerHeight")) &&
      flat(await why.innerText()).includes("links failed: 1 broken link"),
    [box, flat(await why.innerText())],
  );
  await fits("see why");
  await shot("why");

  await page.goto(`${base}/`);
  const on = page.locator(".tr-branch .tr-said:has(a)").first();
  check(
    `${at}: Home names the issue about a branch that fails`,
    (await on.isVisible()) &&
      flat(await on.innerText()).startsWith("About it: "),
  );
  await fits("Home");
  await shot("home");
  await press(page.locator("h1 a", { hasText: "the usual" }));
  await page.waitForURL(/\/agents\/spend\?days=1$/);
  const most = flat(await page.locator(".sp-most").innerText());
  check(
    `${at}: spend that's high says who most of today is`,
    /^\d+% of today is /.test(most),
    most,
  );
  await fits("spend");
  await shot("spend");
}

export default async function walk(w: Walk): Promise<void> {
  const endpoint = process.env["PROGRAM_WEBKIT"];
  const browser =
    endpoint === undefined ? undefined : await webkit.connect(endpoint);
  try {
    const context = await (browser ?? w.context.browser())?.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
    });
    if (context === undefined) throw new Error("no browser for the phone");
    await context.addCookies([
      { name: "githost_session", value: w.seed.session, url: w.base },
    ]);
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    await look(w, page, "phone");
    await context.close();
  } finally {
    await browser?.close();
  }
  w.page.setDefaultTimeout(60_000);
  await w.page.setViewportSize({ width: 1440, height: 900 });
  await look(w, w.page, "desk");
}
