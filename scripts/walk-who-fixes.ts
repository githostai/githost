// "Put somebody on it", from Home: who can take a failing branch, what each is on, and one press to give it to them
// (githost/githost#1130). On the phone in Safari's engine, where $PROGRAM_WEBKIT is set.
//
//   SEED_MORNING=1 SEED_TRIALS=0 node scripts/look.ts --walk scripts/walk-who-fixes.ts
import { type Locator, type Page, webkit } from "playwright-core";
import type { Walk } from "./look.ts";

export const minutes = 8;
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Up to the choice, which only the last look makes. */
async function look(w: Walk, page: Page, at: string): Promise<void> {
  const { base, check } = w;
  const press = (what: Locator): Promise<void> =>
    at === "phone" ? what.tap() : what.click();
  const shot = async (name: string): Promise<void> => {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await w.shot(`${name}-${at}-${colorScheme}`, true, page);
    }
    await page.emulateMedia({ colorScheme: "light" });
  };
  await page.goto(`${base}/`);
  await press(page.getByRole("link", { name: "Put somebody on it" }).first());
  await page.waitForURL(/\/issues\/new\/who$/);
  const rows = (await page.locator(".who-fixes .box-row").allInnerTexts()).map(
    flat,
  );
  check(`${at}: agents to choose from`, rows.length > 1, rows);
  check(
    `${at}: each says what it's on`,
    rows.filter((r) => /You asked: |Asked for: |Last said: /.test(r)).length >
      rows.length / 2,
    rows,
  );
  const over = await page.evaluate<number>(
    "document.documentElement.scrollWidth - innerWidth",
  );
  check(`${at}: the page fits`, over <= 0, over);
  const low = await page
    .locator(".who-fixes .box-row")
    .first()
    .boundingBox()
    .then((b) => (b === null ? 0 : b.y + b.height));
  check(
    `${at}: the first of them is on the first screen`,
    low > 0 && low < (page.viewportSize()?.height ?? 0),
    low,
  );
  await shot("who");
  await page.getByRole("searchbox", { name: /Find an agent/ }).fill("zzz");
  await press(page.getByRole("button", { name: "Find", exact: true }));
  await page.waitForURL(/q=zzz/);
  await shot("none");
  await page.goto(`${base}/harbor/program/issues/new/who`);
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
    const one = page.getByRole("button", { name: /^Choose / }).first();
    const name = ((await one.getAttribute("aria-label")) ?? "").slice(7);
    await one.tap();
    await page.waitForURL(/\/issues\/\d+/);
    const said = flat(await page.locator("body").innerText());
    w.check(
      `one press opened an issue that says who has it: ${name}`,
      said.includes(`${name} has been given this.`),
      said.slice(0, 600),
    );
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await w.shot(`given-phone-${colorScheme}`, true, page);
    }
    await page.goto(`${w.base}/`);
    w.check(
      "Home names the issue, and nobody is asked for again",
      (await page.getByRole("link", { name: "Put somebody on it" }).count()) ===
        0,
    );
    await context.close();
  } finally {
    await browser?.close();
  }
}
