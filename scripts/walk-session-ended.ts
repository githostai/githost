// A form sent after the session ended without a sign-out (githost/program#448): the page that says it wasn't
// saved signs them in from the same tab, and the form opens with their words in it. After a sign-out in
// another tab the words are only on that page, as before. As mara on the seeded team (scripts/look.ts --walk).
import type { Walk } from "./look.ts";

const WORDS = "What harbor is, said again by somebody whose session ran out";

export default async function walk(w: Walk): Promise<void> {
  const { page, context, base, shot, check } = w;
  page.setDefaultTimeout(20_000);
  const cookies = await context.cookies();
  for (const [name, path, field] of [
    ["description", "/orgs/harbor/settings", "#org-description"],
    ["comment", "/harbor/host/issues/{n}", "#comment-body"],
  ] as const) {
    const at = path.replace("{n}", String(w.seed.issues["floor"]));
    await page.goto(base + at);
    await page.locator(field).fill(WORDS);
    await context.clearCookies();
    await page.evaluate(
      `document.querySelector(${JSON.stringify(field)}).form.requestSubmit()`,
    );
    const link = page.getByRole("link", { name: "Sign in", exact: true });
    const offered = page.locator("[data-kept-here] a");
    await offered.waitFor();
    check(
      `${name}: the page offers to sign in from this tab, once`,
      (await page.locator("[data-kept-there]:visible").count()) === 0 &&
        (await link.count()) > 0,
    );
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await shot(`ended-${name}-${String(width)}-${theme}`, true);
      }
    }
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 1440, height: 900 });
    const next = new URL((await offered.getAttribute("href")) ?? "", base);
    check(
      `${name}: it comes back to the form`,
      (next.searchParams.get("next") ?? "").startsWith(at),
      next.href,
    );
    // Signed in again: what the sign-in page would do last.
    await offered.click();
    await page.waitForLoadState();
    await context.addCookies(cookies);
    await page.goto(base + (next.searchParams.get("next") ?? ""));
    check(
      `${name}: the form has the words in it`,
      (await page.locator(field).inputValue()) === WORDS,
      await page.locator(field).inputValue(),
    );
    await page.reload();
    await page.locator(field).fill("");
  }
}
