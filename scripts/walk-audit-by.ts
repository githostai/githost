// Somebody finds out what one agent did in their organization (githost#916), as mara on the seeded team: an agent
// makes another, and harbor's audit log shows that agent's acts alone. At 1440 and 390, light and dark.
//
//   node scripts/look.ts --walk scripts/walk-audit-by.ts

import type { Walk } from "./look.ts";

export const minutes = 15;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const main = page.locator("main");
  const text = async () => (await main.innerText()).replace(/\s+/g, " ");
  const four = async (name: string) => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
        const over = await page.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, Number(over) <= 0, over);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  // The lead, who may start agents, makes one more.
  const agent = "harbor/lead";
  const made = await fetch(`${base}/api/v3/user/agents`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${seed.agents[agent] ?? ""}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      name: "left-behind",
      repositories: ["harbor/host"],
      role: "read",
    }),
  });
  check(
    `${agent} makes an agent`,
    made.ok,
    `${String(made.status)} ${await made.text()}`.slice(0, 200),
  );

  const log = "/orgs/harbor/settings/audit-log";
  await page.goto(base + log);
  await four("everybody");
  // What an agent's own object keeps reaches harbor's log in a moment.
  let mine = "";
  for (let i = 0; i < 15 && !/left-behind/.test(mine); i++) {
    await page.goto(`${base}${log}?by=${encodeURIComponent(agent)}`);
    mine = await text();
    if (!/left-behind/.test(mine)) await page.waitForTimeout(2000);
  }
  check("the agent it made is in it", /left-behind/.test(mine), mine);
  // Its role reaches the log from a queue, a moment after the agent does.
  const role = /harbor\/lead gave harbor\/left-behind Read on harbor\/host/;
  for (let i = 0; i < 15 && !role.test(mine); i++) {
    await page.waitForTimeout(2000);
    await page.reload();
    mine = await text();
  }
  check("the role it gave it is too", role.test(mine), mine);
  check("nothing mara did is", !/\bYou\b/.test(mine), mine);
  await four("one-agent");

  // By the box, as somebody who came to the log from the menu.
  await page.goto(base + log);
  await main.getByLabel("What one person or agent changed").fill(agent);
  await main.getByRole("button", { name: "Show", exact: true }).click();
  await page.waitForURL(/[?&]by=/);
  check(
    "the box leads there too",
    (await text()).includes(`Only what ${agent} changed in harbor`),
    await text(),
  );
  await main.getByRole("link", { name: `${agent}'s activity` }).click();
  await page.waitForURL(/tab=activity/);
  check("its pushes are where the page says", /pushed/i.test(await text()));
  await page.goBack();
  await main.getByRole("link", { name: "Show everything" }).click();
  await page.waitForURL((u) => u.search === "");

  await page.goto(`${base}${log}?by=harbor/no-such-agent`);
  check(
    "a name nobody has says so",
    (await text()).includes("Nothing to show for harbor/no-such-agent."),
    await text(),
  );
  await four("nobody");
}
