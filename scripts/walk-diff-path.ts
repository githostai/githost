// A changed file's head on a phone (scripts/look.ts --walk): a path longer than the head is wide stays
// beside its fold's chevron, wrapping within itself, instead of dropping to a line of its own and leaving
// the chevron alone above it, and breaks after a "/" rather than inside a folder's name (components/Path).
// The seeded paths are short, so the walk gives the first file a long one, drawn as Path draws it.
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
        const parts = ${JSON.stringify(LONG)}.split("/");
        h.replaceChildren(...parts.flatMap((p, i) => {
          const span = document.createElement("span");
          span.className = "path-part " + (i < parts.length - 1 ? "fd-dir" : "fd-name");
          span.textContent = i < parts.length - 1 ? p + "/" : p;
          return i > 0 ? [document.createElement("wbr"), span] : [span];
        }));
        const head = h.closest(".fd-head").getBoundingClientRect();
        return Math.round(h.getBoundingClientRect().top - head.top);
      })()`);
      check(
        `a long path sits beside its chevron at ${String(width)} ${colorScheme}`,
        gap >= 0 && gap < 16,
        gap,
      );
      // Each folder keeps together on one line: a wrap falls after its "/".
      const whole = await page.evaluate<boolean>(`(() => {
        const parts = [...document.querySelectorAll(".fd-head .fd-path .fd-dir.path-part")];
        const line = Math.min(...parts.map((p) => p.getBoundingClientRect().height));
        return parts.length > 0 && parts.every((p) => p.getBoundingClientRect().height < line * 1.5);
      })()`);
      check(
        `its folders wrap after their "/" at ${String(width)} ${colorScheme}`,
        whole,
      );
      await page.locator(".fd-head").first().scrollIntoViewIfNeeded();
      await shot(`diff-path-${String(width)}-${colorScheme}`);
    }
}
