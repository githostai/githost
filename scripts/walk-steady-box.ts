// What somebody presses stays put and says what's so (githost#388): the line that says who reads a
// comment stands above the Comment button, and doesn't move it while it's pressed, and a pull request whose check is still running isn't called ready to merge.
//
//   node scripts/look.ts --walk scripts/walk-steady-box.ts
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const four = async (name: string, each: () => Promise<void>) => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await each();
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
  };
  const words = "@harbor/lead could you look at this?";

  await four("comment", async () => {
    await page.goto(
      `${base}/harbor/host/issues/${String(seed.issues["floor"])}`,
    );
    const button = page
      .locator("#new-comment")
      .getByRole("button", { name: "Comment", exact: true });
    const box = page.locator("#comment-body");
    await box.click();
    await box.fill("");
    // The page before this one kept its words, and brought their row back.
    await page
      .locator("#new-comment .reach-row")
      .first()
      .waitFor({ state: "detached" });
    // The name is finished by leaving the box, which here is the press itself.
    await box.pressSequentially("Could you look at this, @harbor/lead");
    await button.scrollIntoViewIfNeeded();
    const row = page.locator("#new-comment .reach-row", {
      hasText: "harbor/lead",
    });
    const before = await button.boundingBox();
    if (before === null) throw new Error("no Comment button");
    await page.mouse.move(before.x + 20, before.y + before.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(2_000);
    const held = await button.boundingBox();
    check(
      "the Comment button stays under the press",
      held?.y === before.y && (await row.count()) === 0,
      [before.y, held?.y],
    );
    // Let go beside it, so nothing is posted.
    await page.mouse.move(2, 2);
    await page.mouse.up();
    await row.waitFor();
    const said = await row.boundingBox();
    const after = await button.boundingBox();
    check(
      "the line stands above the button",
      said !== null && after !== null && said.y + said.height <= after.y,
      [said?.y, after?.y],
    );
    await page
      .locator("#new-comment .reach-row")
      .first()
      .scrollIntoViewIfNeeded();
  });

  for (const key of ["mainfix", "pool"])
    await four(`merge-${key}`, async () => {
      await page.goto(`${base}/harbor/host/pull/${String(seed.pulls[key])}`);
      const said = page.getByText("Some checks haven't finished").first();
      await said.waitFor();
      await said.scrollIntoViewIfNeeded();
      check(
        "its icon isn't green either",
        (await page.locator(".station-icon.tone-success").count()) === 0,
      );
      check(
        "it isn't called ready while its check runs",
        !(await page.locator("main").innerText()).includes(
          "Nothing blocks merging",
        ),
      );
    });

  await four("review", async () => {
    await page.goto(
      `${base}/harbor/host/pull/${String(seed.pulls["mainfix"])}`,
    );
    // Folded for somebody who has reviewed it already.
    const again = page.getByText("Review again", { exact: true });
    if ((await again.count()) > 0) await again.first().click();
    // The box for words comes once somebody says what kind of review it is.
    await page.locator('.review-form input[name="event"]').first().check();
    const box = page.locator("textarea[data-keep=review]").first();
    await box.scrollIntoViewIfNeeded();
    await box.fill("");
    await box.pressSequentially(words);
    const row = page.locator(".review-form .reach .reach-row").first();
    await row.waitFor();
    await row.scrollIntoViewIfNeeded();
  });
}
