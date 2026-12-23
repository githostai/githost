// The owner of a program with dozens of agents finds who can change harbor/host, however they came by it, and takes one
// out (githost#902, githost#906), as mara on the seeded team at that size: by role, by name, and those with a role on
// every repository; and past the first hundred. Each page is looked at on a desktop and a phone, light and dark.
//
//   SEED_ACCESS=1 node scripts/look.ts --walk scripts/walk-who-reaches.ts

import type { Walk } from "./look.ts";

export const minutes = 25;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(30_000);
  const main = async () =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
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
  const open = async (path: string) => {
    const r = await page.goto(base + path);
    check(`${path} opens`, r?.status() === 200, r?.status());
  };
  const says = async (what: string, re: RegExp) => {
    const t = await main();
    check(what, re.test(t), t.slice(0, 1200));
  };
  const press = async (name: RegExp) => {
    const t = page
      .locator("main")
      .getByRole("button", { name })
      .or(page.locator("main").getByRole("link", { name }))
      .first();
    await t.click();
    await page.waitForLoadState("load");
    await page.waitForTimeout(400);
  };
  // Who can push to harbor/host.
  await open("/harbor/host/settings/access");
  await four("collaborators");
  await says(
    "it says who has a role on everything",
    /2 agents are here because they have a role on every repository/,
  );
  await says("it says who can push to main", /\d+ can push to main\./);
  await says(
    "and what holds them there",
    /main has no rule, so what they push there lands at once|What main's rule asks:/,
  );
  await press(/^See who$/);
  check(
    "See who asks for main's",
    new URL(page.url()).searchParams.get("main") === "1",
    page.url(),
  );
  check(
    "and its heading says how many",
    /^\d+ can push to main$/.test(
      await page.locator("main #direct-h").innerText(),
    ),
  );
  await four("collaborators-main");
  await open("/harbor/host/settings/access");
  await press(/^See them$/);
  await says(
    "and shows them",
    /Admin 1 harbor\/release-notes-old .*Write 1 harbor\/no-budget/,
  );
  await four("collaborators-everywhere");
  await press(/^Remove harbor\/release-notes-old/);
  await says("only from here", /from harbor\/host only\?/);
  await four("collaborators-everywhere-asked");
  await open("/harbor/host/settings/access");
  await press(/^Show all \d+ with Write/);
  const first = await main();
  await press(/^Next/);
  check("Next goes on to others", (await main()) !== first);
  await four("collaborators-write-2");
  await open("/harbor/host/settings/access");
  await page.fill("input[name=find]", "box-trial-9");
  await page.keyboard.press("Enter");
  await page.waitForURL(/[?&]find=box-trial-9/);
  await says("found by name", /Admin 1 harbor\/box-trial-9/);
  await four("collaborators-found");
  await press(/^Remove harbor\/box-trial-9/);
  await four("collaborators-remove");
  // Every other list an owner pages through goes on to a second page too.
  for (const path of ["/orgs/harbor/settings/agents", "/orgs/harbor/people"]) {
    await open(path);
    const next = page.locator("main").getByRole("link", { name: /^Next/ });
    if ((await next.count()) === 0) {
      check(`${path} has one page`, true);
      continue;
    }
    const was = await main();
    await press(/^Next/);
    check(`${path}: Next goes on to others`, (await main()) !== was);
  }
  await open("/harbor/charts");
  await says("a repository's first page", /Access/);
  await open("/new");
  await four("new");
  await open("/harbor/host/people");
  await four("members");
  await open("/orgs/harbor/settings/agents");
  await four("org-agents");
}
