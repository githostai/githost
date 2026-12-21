// /changelog's "since you last looked", in mara's team (scripts/look.ts --walk): the reader's mark through
// the real route, then the line's pictures. The mark only moves forward, so each picture is given the
// same earlier mark by the page's own request, answered here.
import type { Page } from "playwright-core";
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, context, base, cut, check } = w;
  const mark = async (at: number): Promise<unknown> => {
    const r = await context.request.post(`${base}/-/read/changelog`, {
      headers: { origin: base, "content-type": "application/json" },
      data: { at },
    });
    return r.ok()
      ? ((await r.json()) as { previous: unknown }).previous
      : r.status();
  };
  const first = await mark(1);
  check("a first read has no mark", first === null, String(first));
  const second = await mark(2);
  check("the next read answers the first", second === 1, String(second));
  const back = await mark(1);
  check("an older read doesn't move it back", back === 2, String(back));

  // Three entries unread: the mark just below the fourth newest.
  await page.goto(`${base}/changelog`);
  // Strings, as walk-changelog.ts does: scripts are checked without the DOM's types.
  const stamps: unknown = await page.evaluate(
    `[...document.querySelectorAll(".cl-entry[data-at]")].map((e) => Number(e.dataset.at))`,
  );
  if (!Array.isArray(stamps)) throw new Error("no entries");
  const fourth: unknown = stamps.map(Number).sort((a, b) => b - a)[3];
  if (typeof fourth !== "number") throw new Error("fewer than four entries");
  const earlier = async (p: Page) => {
    await p.route("**/-/read/changelog", (route) =>
      route.fulfill({ json: { previous: fourth } }),
    );
    await p.reload({ waitUntil: "load" });
    await p.locator(".cl-since:not([hidden])").waitFor();
    const said = await p.locator(".cl-since").textContent();
    check(
      "it says three are new",
      said?.startsWith("3 new since you last looked") === true,
      said ?? "",
    );
  };
  await cut("changelog-since", "/changelog", {
    el: ".cl-lede, .cl-feed, .cl-since",
    // The heading is as wide as the column; the words under it are held to 36em.
    ready: earlier,
  });
}
