// Coming back to a team after an hour, pictured for new readers (githost/githost#681, #666), on the team seeded with
// SEED_MORNING=1 (scripts/seed-team.ts): the Agents list, then the page of each agent that wrote to mara and of one
// in each of #666's states (waiting, working, finished, stopped), at phone and desktop widths in light and dark.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-coming-back.ts
import type { Walk } from "./look.ts";

const AGENTS = [
  "ledger-check",
  "notes-sweep",
  "schema-follow",
  "agents-routes",
  "tide-tables",
  "harbor-notes",
  "keys-door",
] as const;

const words = async (w: Walk, where: string): Promise<string> =>
  (await w.page.locator(where).first().innerText()).replace(/\s+/g, " ").trim();

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      const at = `${String(width)}-${colorScheme}`;
      await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
      await page.emulateMedia({ colorScheme });

      await page.goto(`${base}/agents`);
      await page.waitForTimeout(800);
      await shot(`list-${at}`, true);
      const list = await words(w, "main");
      check(
        `the list says Waiting for you at ${at}`,
        list.includes("Waiting for you"),
        list.slice(0, 300),
      );

      for (const name of AGENTS) {
        await page.goto(`${base}/agents/harbor/${name}`);
        await page.waitForTimeout(800);
        await shot(`${name}-${at}`, true);
        check(`${name} at ${at}`, true, (await words(w, "main")).slice(0, 300));
      }
    }
}
