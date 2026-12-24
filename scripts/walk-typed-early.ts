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
    // A review: its words stay too, and Approve only where it's known what it was given for.
    const pull = `${w.base}/harbor/host/pull/${String(w.seed.pulls["listing"])}`;
    const approve = page.locator('.review-form input[value="APPROVE"]');
    const review = page.locator('textarea[data-keep="review"]');
    const left = async (): Promise<unknown> => ({
      words: await review.inputValue(),
      approve: await approve.isChecked(),
    });
    for (const early of [true, false]) {
      if (early)
        await page.route(
          (u) => u.pathname.endsWith(".js"),
          async (r) => {
            await new Promise((done) => setTimeout(done, 4000));
            await r.continue();
          },
        );
      await page.goto(pull, { waitUntil: early ? "commit" : "load" });
      if (!early) await page.waitForTimeout(500);
      // Folded until it's asked for, on a pull request of your own agent's (githost#1038).
      await page
        .locator(".review-form details.rf-again:not([open]) > summary")
        .press("Enter");
      await approve.press("Space");
      await review.fill(EARLY);
      // Away before the page's script has run: nothing kept them.
      await page.goto(`${w.base}/agents`);
      await page.unrouteAll({ behavior: "wait" });
      await back();
      w.check(
        early
          ? "review: typed before the page was ready, the words stay and Approve doesn't"
          : "review: typed once it was ready, both are still there",
        (await review.inputValue()) === EARLY &&
          (await approve.isChecked()) === !early,
        { left: await left(), state: await state() },
      );
      w.check(
        "review: and they're in sight, not folded away",
        await review.waitFor({ state: "visible", timeout: 5_000 }).then(
          () => true,
          () => false,
        ),
      );
      if (early) {
        // The same words, kept with no answer chosen, in the page the pictures are taken of.
        const kept = await page.evaluate<Record<string, string>>(
          "({ ...sessionStorage })",
        );
        await w.page.goto(pull);
        await w.page.evaluate(
          `Object.entries(${JSON.stringify(kept)}).forEach(([k, v]) => sessionStorage.setItem(k, v))`,
        );
        await w.page.goto(pull);
        const words = w.page.locator('textarea[data-keep="review"]');
        await words.waitFor({ state: "visible" });
        for (const width of [1440, 390])
          for (const colorScheme of ["light", "dark"] as const) {
            await w.page.setViewportSize({ width, height: 844 });
            await w.page.emulateMedia({ colorScheme });
            await words.scrollIntoViewIfNeeded();
            await w.shot(`review-back-${String(width)}-${colorScheme}`);
          }
        await w.page.evaluate("sessionStorage.clear()");
      }
      await page.evaluate("sessionStorage.clear()");
    }
  } finally {
    await browser.close();
  }
}
