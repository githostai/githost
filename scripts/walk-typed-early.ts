// Words typed before the page's script is ready, then left and come back to, are still there, and so are the newest
// ones typed on a page that was come back to, time after time (githost#388).
//
//   node scripts/look.ts --walk scripts/walk-typed-early.ts
import { chromium } from "playwright-core";
import type { Walk } from "./look.ts";

const EARLY = "Typed before the page was ready.";

export default async function walk(w: Walk): Promise<void> {
  const browser = await chromium.launch({
    channel: "chrome",
    ignoreDefaultArgs: ["--disable-back-forward-cache"],
  });
  try {
    const context = await browser.newContext({
      storageState: await w.context.storageState(),
    });
    const page = await context.newPage();
    const back = async (): Promise<void> => {
      await page.evaluate("void setTimeout(() => history.back(), 0)");
      await page.waitForTimeout(2000);
    };
    const state = (): Promise<unknown> =>
      page.evaluate(
        `({ url: location.href, left: window.__left === true, nav: performance.getEntriesByType("navigation")[0].type, kept: Object.keys(sessionStorage).filter((k) => /githost:(write|box):/.test(k)).map((k) => k + "=" + sessionStorage.getItem(k)) })`,
      );
    for (const [name, at, text] of [
      [
        "comment",
        `${w.base}/harbor/host/issues/${String(w.seed.issues["floor"])}`,
        "#comment-body",
      ],
      [
        "message",
        `${w.base}/agents/harbor/floor-schema`,
        "textarea[data-write]",
      ],
    ] as const) {
      const box = page.locator(text);
      // Its scripts come four seconds late, as on a slow connection.
      await page.route(
        (u) => u.pathname.endsWith(".js"),
        async (r) => {
          await new Promise((done) => setTimeout(done, 4000));
          await r.continue();
        },
      );
      await page.goto(at, { waitUntil: "commit" });
      await box.fill(EARLY);
      const early = await state();
      await page.waitForLoadState("load");
      await page.unrouteAll({ behavior: "wait" });
      await page.waitForTimeout(500);
      w.check(
        `${name}: typed early, kept once it's ready`,
        JSON.stringify(await state()).includes(EARLY),
        { early, ready: await state() },
      );
      await page.goto(`${w.base}/agents`);
      await back();
      w.check(
        `${name}: typed early, still there on Back`,
        (await box.inputValue()) === EARLY,
        { box: await box.inputValue(), state: await state() },
      );
      await box.fill("");
      // The step that failed, over and over: typed on a page come back to, left by a link.
      for (let i = 0; i < 8; i++) {
        const words = `${EARLY} ${String(i)}`;
        await box.fill(words);
        const typed = await state();
        await page.evaluate("window.__left = true");
        await page.evaluate(
          `void setTimeout(() => document.querySelector('a[href="/agents"]').click(), 0)`,
        );
        await page.waitForURL(`${w.base}/agents`);
        const away = await state();
        await back();
        const got = await box.inputValue();
        w.check(
          `${name}: left by a link and back, ${String(i)}`,
          got === words,
          got === words ? undefined : { got, typed, away, now: await state() },
        );
      }
      await box.fill("");
    }
  } finally {
    await browser.close();
  }
}
