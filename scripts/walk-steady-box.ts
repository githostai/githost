// What somebody presses stays put and says what's so (githost#388): naming an agent in a comment doesn't move the
// Comment button, and a pull request whose check is still running isn't called ready to merge.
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
    const before = await button.boundingBox();
    const at = await page.evaluate<number>("scrollY");
    await box.pressSequentially(words);
    await page.locator("#new-comment .reach-row").first().waitFor();
    const after = await button.boundingBox();
    const moved =
      (after?.y ?? 0) +
      (await page.evaluate<number>("scrollY")) -
      (before?.y ?? 0) -
      at;
    check("the Comment button stays where it was", moved === 0, moved);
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
          "All requirements are met",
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
    const row = page.locator(".rf-actions ~ .reach .reach-row").first();
    await row.waitFor();
    await row.scrollIntoViewIfNeeded();
  });
}
