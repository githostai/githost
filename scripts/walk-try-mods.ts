// Trying the mods a repository already has, each from its own row (githost#881): what it would do is said under the
// row, on the screen, by keyboard and on a phone, and so is what a trial leaves out. Before that, one that isn't added
// yet, where somebody has just committed a photo and a long page.
//
//   node scripts/look.ts --walk scripts/walk-try-mods.ts
import { randomBytes } from "node:crypto";
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const mods = `${base}/harbor/host/mods`;
  // A photo's text is never shown to a mod, and that's no trial gone wrong (githost#881).
  for (const [path, bytes] of [
    ["site/beans.jpg", randomBytes(200_000)],
    ["site/seeds.html", Buffer.from("<p>beans</p>\n".repeat(60_000))],
  ] as const) {
    const put = await fetch(
      `${base}/api/v3/repos/harbor/host/contents/${path}`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${seed.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          message: `Add ${path}`,
          content: bytes.toString("base64"),
        }),
      },
    );
    check(`${path} is committed`, put.status === 201, put.status);
  }
  for (const [width, colorScheme] of [
    [390, "light"],
    [1440, "dark"],
  ] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme });
    await page.goto(`${mods}/no-home-paths`);
    await page.locator(".trials").first().waitFor();
    const says = (await page.locator(".trials").first().innerText()).replace(
      /\s+/g,
      " ",
    );
    console.log(`with a photo pushed: ${says}`);
    check(
      "a photo and a long page pushed leave the count, and what wasn't seen",
      says.includes("It would have refused") &&
        says.includes("It saw only part of") &&
        !says.includes("couldn't try"),
      says,
    );
    await shot(`photo-${String(width)}-${colorScheme}`, true);
  }
  const box = page.locator("#made-up");
  if ((await box.locator("#made-text").isVisible()) === false)
    await box.locator("summary").click();
  await box.locator("#made-path").fill("site/seeds.html");
  // 650 KB, past what a mod is shown of one file (mods-offered.ts TEXT_MOST). On one line: Chrome takes over 30 s to fill
  // any box with this many.
  await box.locator("#made-text").fill("<p>beans</p> ".repeat(50_000));
  await box.getByRole("button", { name: "Try it on this file" }).click();
  const answer = page.locator(".made-says");
  await answer.waitFor();
  const made = (await answer.innerText()).replace(/\s+/g, " ");
  check(
    "a long made-up page would go in without being read whole",
    made.includes("without reading all of it"),
    made,
  );
  await shot("made-up-long", true);
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(mods);
  await shot("mods-1440-light");
  const files = await page.evaluate<string[]>(
    `[...document.querySelectorAll(".mod-file")].map((r) => r.id.replace(/^mod-/, ""))`,
  );
  check("there are mods to try", files.length > 1, files);
  for (const [i, file] of files.entries()) {
    const dark = i % 2 === 1;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: dark ? "dark" : "light" });
    await page.goto(mods);
    const row = page.locator(`[id="mod-${file}"]`);
    const press = row.getByRole("link", { name: /^Try / });
    check(`${file} has one Try it`, (await press.count()) === 1);
    await press.focus();
    await page.keyboard.press("Enter");
    await page.waitForURL((u) => u.searchParams.get("try") === file);
    const panel = row.locator(".mod-file-try");
    await panel.locator(".tried").waitFor();
    await page.waitForTimeout(500);
    const top = (await panel.boundingBox())?.y ?? -1;
    check(`${file}'s trial is on the screen`, top >= 0 && top < 700, top);
    const says = (await panel.innerText()).replace(/\s+/g, " ");
    console.log(`${file} says: ${says}`);
    check(`${file} could be tried`, !says.includes("What went wrong"), says);
    check(
      `${file}'s row still leads to Take out`,
      (await row.getByRole("link", { name: /^Take out / }).count()) === 1,
    );
    await shot(`${file}-1440-${dark ? "dark" : "light"}`);
    await page.setViewportSize({ width: 390, height: 844 });
    await row.scrollIntoViewIfNeeded();
    const wide = await page.evaluate<number>(
      "document.documentElement.scrollWidth - innerWidth",
    );
    check(`${file}'s trial fits a phone`, wide <= 0, wide);
    await page.evaluate(
      `document.querySelector(".mod-file-try").scrollIntoView({ block: "start" })`,
    );
    await shot(`${file}-390-${dark ? "dark" : "light"}`);
  }
  // Closing it comes back to the same row.
  await page.locator(".mod-file-try a", { hasText: "Close" }).click();
  await page.waitForURL((u) => !u.searchParams.has("try") && u.hash !== "");
  check(
    "Close puts the trial away",
    (await page.locator(".mod-file-try").count()) === 0,
  );
}
