// An agent's page in each of the four states its person meets (githost/githost#666), on the team seeded with
// SEED_MORNING=1 (scripts/seed-team.ts): waiting on mara (agents-routes says its goal is done), working with
// nothing asked of her (tide-tables, two commits on a branch and no pull request), finished (harbor-notes, its
// goal called done, pushed straight to main) and stopped (keys-door), at phone and desktop widths in light and dark.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-four-rows.ts
import type { Walk } from "./look.ts";

const ROWS: readonly (readonly [string, string, RegExp])[] = [
  [
    "waiting",
    "agents-routes",
    /^Agents routes harbor\/agents-routes Waiting for you .*It says it's done, and waits for your Done or Not yet\. It's still working meanwhile\..*You asked for .* agents-routes says it's done\./,
  ],
  ["working", "tide-tables", /It needs nothing from you/],
  ["finished", "harbor-notes", /Asked for .* It's done\./],
  ["stopped", "keys-door", /Suspended|Stopped/],
];

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      const at = `${String(width)}-${colorScheme}`;
      await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
      await page.emulateMedia({ colorScheme });
      for (const [row, name, says] of ROWS) {
        await page.goto(`${base}/agents/harbor/${name}`);
        await page.waitForTimeout(1200);
        const over = Number(
          await page.evaluate(
            "document.documentElement.scrollWidth - innerWidth",
          ),
        );
        check(`${row} fits at ${at}`, over <= 0, over);
        const whole = (await page.locator("main").first().innerText())
          .replace(/\s+/g, " ")
          .trim();
        check(`${row} at ${at}`, says.test(whole), whole.slice(0, 400));
        if (name === "tide-tables")
          check(
            `tide-tables' work is on its branch at ${at}`,
            /agents\/tide-tables/.test(whole) &&
              /ahead of main|commits? ahead|2 commits/.test(whole),
            whole.slice(0, 600),
          );
        if (name === "harbor-notes")
          check(
            `harbor-notes pushed straight to main at ${at}`,
            /Pushed straight to main/.test(whole),
            whole.slice(0, 600),
          );
        if (row !== "working")
          check(
            `${row} says nothing of needing nothing at ${at}`,
            !/It needs nothing from you/.test(whole),
            "",
          );
        await shot(`${row}-${at}`);
      }
    }
}
