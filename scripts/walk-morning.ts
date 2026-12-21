// Writing to agents, pictured for new readers (githost/githost#599), on the team seeded with SEED_MORNING=1
// (scripts/seed-team.ts): an agent's box with each of its tabs, the Agents page after a morning of writing to
// five agents, and the box of an agent eight deep, at phone and desktop widths in light and dark.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-morning.ts
import type { Walk } from "./look.ts";

const text = async (w: Walk, where: string): Promise<string> =>
  (await w.page.locator(where).first().innerText()).replace(/\s+/g, " ").trim();

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      const at = `${String(width)}-${colorScheme}`;
      await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
      await page.emulateMedia({ colorScheme });
      const fits = async (what: string): Promise<void> => {
        const over = Number(
          await page.evaluate(
            "document.documentElement.scrollWidth - innerWidth",
          ),
        );
        check(`${what} fits at ${at}`, over <= 0, over);
      };

      await page.goto(`${base}/agents/harbor/agents-routes`);
      await page.waitForTimeout(800);
      await fits("an agent's page");
      await shot(`page-${at}`, true);
      await page.locator("[data-write-box]").scrollIntoViewIfNeeded();
      await shot(`message-${at}`);
      check("message", true, await text(w, "[data-write-box]"));
      await page.locator('[data-write-tab="comment"]').click();
      await page.waitForTimeout(300);
      await shot(`comment-${at}`);
      check("comment", true, await text(w, "[data-write-box]"));

      await page.goto(`${base}/agents`);
      await page.waitForTimeout(800);
      await fits("the Agents page");
      await shot(`agents-${at}`, true);
      check(
        "five blocks of words and answers",
        (await page.locator(".st").count()) === 5,
        await page.locator(".st").count(),
      );

      await page.goto(`${base}/agents/harbor/replay-diff`);
      await page.waitForTimeout(800);
      await fits("an agent eight deep");
      await page.locator("#write-text").click();
      // Everyone who can read it, and Send, are below the box: on a phone they start under the edge.
      await page.locator("[data-write-box]").evaluate((box: Element) => {
        box.scrollIntoView({ block: "end" });
      });
      await page.waitForTimeout(300);
      await shot(`deep-${at}`);
      check("eight deep", true, await text(w, "[data-write-box]"));
      const whole = await text(w, "main");
      check(
        "started by the agent above it",
        whole.includes("started by harbor/checks-replay"),
        whole.slice(0, 200),
      );
    }
}
