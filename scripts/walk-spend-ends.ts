// Spend and Home say how the spending ends: what's left of the budgets, and whom nothing limits, with the way to give
// one a budget (githost/githost#1134). On the phone in Safari's engine, where $PROGRAM_WEBKIT is set.
//
//   SEED_MORNING=1 SEED_SPEND_DAYS=26 SEED_TRIALS=0 node scripts/look.ts --walk scripts/walk-spend-ends.ts
import { type Page, webkit } from "playwright-core";
import type { Walk } from "./look.ts";

export const minutes = 8;
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

async function look(w: Walk, page: Page, at: string): Promise<void> {
  const { base, check } = w;
  const shot = async (name: string): Promise<void> => {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await w.shot(`${name}-${at}-${colorScheme}`, true, page);
    }
    await page.emulateMedia({ colorScheme: "light" });
  };
  await page.goto(`${base}/`);
  console.log(
    `${at}, Home: ${flat(await page.locator(".sp-card").innerText())}`,
  );
  await page.goto(`${base}/agents/spend?days=1`);
  const said = flat(await page.locator(".sp-ends").innerText());
  check(
    `${at}: Spend says how it ends`,
    /can spend about \$[\d,.]+ more|Nothing limits what/.test(said),
    said,
  );
  console.log(`${at}, Spend: ${said}`);
  const over = await page.evaluate<number>(
    "document.documentElement.scrollWidth - innerWidth",
  );
  check(`${at}: the page fits`, over <= 0, over);
  await shot("spend");
  const give = page.locator(".sp-ends a").first();
  if ((await give.count()) > 0) {
    await (at === "phone" ? give.tap() : give.click());
    await page.waitForURL(/give=1/);
    check(
      `${at}: and it leads to the form that gives a budget`,
      await page.locator("#give").isVisible(),
    );
    await shot("give");
  }
}

export default async function walk(w: Walk): Promise<void> {
  w.page.setDefaultTimeout(60_000);
  await w.page.setViewportSize({ width: 1440, height: 900 });
  await look(w, w.page, "desk");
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
}
