// An agent's page in each of the states its person meets (githost/githost#666), on the team seeded with
// SEED_MORNING=1 (scripts/seed-team.ts): waiting on mara (agents-routes says its goal is done; ledger-check asked
// her in a comment), working with nothing asked of her (tide-tables, two commits on a branch and no pull request),
// finished (harbor-notes, its goal called done, pushed straight to main) and stopped (keys-door). Then a start on
// the organization's laptop, which is never turned on: held for as long as that takes, since a person asked for it
// (githost/githost#1156), and then called off. At phone and desktop widths, light and dark.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-four-rows.ts
import type { Walk } from "./look.ts";

const ROWS: readonly (readonly [string, string, RegExp])[] = [
  [
    "waiting",
    "agents-routes",
    /^Agents routes harbor\/agents-routes Working for \d+ \w+ .*It says it's done, and waits for your review of .+ and your Done or Not yet on its goal\. It's still working meanwhile\..*You asked for .* agents-routes says it's done\..*Done marks the goal met, and agents-routes stops working toward it\./,
  ],
  ["asked", "ledger-check", /Waiting for you/],
  ["working", "tide-tables", /^tide-tables Working for \d+ \w+ /],
  [
    "finished",
    "harbor-notes",
    /harbor-notes isn't running\. Write to it and it starts again, going on with its conversation\..*Asked for .* It's done\./,
  ],
  ["stopped", "keys-door", /Suspended|Stopped/],
];
const SIZES = [1440, 390] as const;
const SCHEMES = ["light", "dark"] as const;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  const at = (width: number, scheme: string) => `${String(width)}-${scheme}`;
  const look = async (
    width: number,
    scheme: (typeof SCHEMES)[number],
  ): Promise<void> => {
    await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
    await page.emulateMedia({ colorScheme: scheme });
  };
  const open = async (name: string, where: string): Promise<string> => {
    await page.goto(`${base}/agents/harbor/${name}`);
    await page.waitForTimeout(1200);
    const over = Number(
      await page.evaluate("document.documentElement.scrollWidth - innerWidth"),
    );
    check(`${name} fits at ${where}`, over <= 0, over);
    return (await page.locator("main").first().innerText())
      .replace(/\s+/g, " ")
      .trim();
  };
  for (const width of SIZES)
    for (const scheme of SCHEMES) {
      const where = at(width, scheme);
      await look(width, scheme);
      for (const [row, name, says] of ROWS) {
        const whole = await open(name, where);
        check(`${row} at ${where}`, says.test(whole), whole.slice(0, 400));
        if (name === "tide-tables")
          check(
            `tide-tables' work is on its branch at ${where}`,
            /agents\/tide-tables/.test(whole) &&
              /ahead of main|commits? ahead|2 commits/.test(whole),
            whole.slice(0, 600),
          );
        if (name === "harbor-notes")
          check(
            `harbor-notes pushed straight to main at ${where}`,
            /Pushed straight to main/.test(whole),
            whole.slice(0, 600),
          );
        await shot(`${row}-${where}`);
      }
    }

  // harbor-notes started again on the organization's laptop, which never connects.
  const laptop = seed.laptop;
  check(
    "the seed joined the organization's laptop",
    laptop !== undefined,
    laptop,
  );
  if (laptop === undefined) return;
  const started = await fetch(
    `${base}/api/v3/users/harbor%2Fharbor-notes/sessions`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ runner: laptop }),
    },
  );
  check(
    "a start on the organization's laptop is taken",
    started.ok,
    `${String(started.status)} ${await started.text()}`,
  );
  for (const width of SIZES)
    for (const scheme of SCHEMES) {
      const where = at(width, scheme);
      await look(width, scheme);
      const whole = await open("harbor-notes", where);
      check(
        `held on her laptop at ${where}`,
        /^harbor-notes (Waiting for you .*Waiting for you to start laptop: wake it or turn it on. If it stays offline, open a terminal there and run githost-runner|Waiting .*Waiting for laptop to come back)\./.test(
          whole,
        ) && !/Working/.test(whole.slice(0, 200)),
        whole.slice(0, 400),
      );
      await shot(`held-${where}`);
    }
  await page
    .getByRole("button", { name: /Call it off/ })
    .first()
    .click();
  await page.waitForURL(/done=|failed=/);
  check("calling it off is taken", /done=/.test(page.url()), page.url());
  for (const width of SIZES)
    for (const scheme of SCHEMES) {
      const where = at(width, scheme);
      await look(width, scheme);
      const whole = await open("harbor-notes", where);
      check(
        `called off at ${where}`,
        /You called it off before it began\./.test(whole) &&
          !/Waiting for laptop/.test(whole.slice(0, 400)),
        whole.slice(0, 400),
      );
      await shot(`called-off-${where}`);
    }
}
