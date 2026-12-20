// A changed file's head on a phone (scripts/look.ts --walk): a path longer than the head is wide stays
// beside its fold's chevron, wrapping within itself, instead of dropping to a line of its own and leaving
// the chevron alone above it. The seeded paths are short, so the walk gives the first file a long one.
import type { Walk } from "./look.ts";

const LONG =
  "src/integrations/legacy-billing/region-lookup/resolve-billing-region-from-postal-address.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(20_000);
  // A commit's page folds each file under its head (components/Diff.astro); the newest has files.
  await page.goto(`${base}/harbor/host/commits`);
  const first = page.locator('a[href*="/harbor/host/commit/"]').first();
  await page.goto(new URL((await first.getAttribute("href")) ?? "", base).href);
  for (const colorScheme of ["light", "dark"] as const)
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      // The path's top against its head's: beside the chevron, they're on the same first line.
      const gap = await page.evaluate<number>(`(() => {
        const h = document.querySelector(".fd-head .fd-path");
        if (h === null) return -1;
        h.textContent = ${JSON.stringify(LONG)};
        const head = h.closest(".fd-head").getBoundingClientRect();
        return Math.round(h.getBoundingClientRect().top - head.top);
      })()`);
      check(
        `a long path sits beside its chevron at ${String(width)} ${colorScheme}`,
        gap >= 0 && gap < 16,
        gap,
      );
      await page.locator(".fd-head").first().scrollIntoViewIfNeeded();
      await shot(`diff-path-${String(width)}-${colorScheme}`);
    }
}
