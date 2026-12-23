// The owner of a program with dozens of agents finds who has which key and what one agent may do, and takes either away
// (githost#902), as mara on the seeded team at that size: one key taken from everybody who has it, and one agent kept
// out of one repository. Each page is looked at on a desktop and a phone, light and dark.
//
//   SEED_ACCESS=1 node scripts/look.ts --walk scripts/walk-who-can.ts

import type { Walk } from "./look.ts";

export const minutes = 25;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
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
  const api = async (method: string, path: string) => {
    const r = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${seed.token}` },
    });
    return { status: r.status, text: await r.text() };
  };

  // One key, taken from everybody.
  await open("/orgs/harbor/settings/keys");
  await four("keys");
  await press(/^CLOUDFLARE_API_TOKEN/);
  await four("key");
  await press(/^Take it from everyone/);
  await says(
    "it says what taking it does",
    /The next use of it fails for 19 agents.*used it in the last 7 days/,
  );
  await four("key-asked");
  await press(/^Take CLOUDFLARE_API_TOKEN from everyone/);
  await says("it says it's done", /Taken from everyone/);
  await four("key-taken");
  await open("/agents/harbor/lead");
  await says("lead's page no longer has it", /^(?!.*CLOUDFLARE_API_TOKEN)/);
  await says("and still has the other", /TIDE_TABLES_KEY/);
  await four("agent-lead");

  // One agent, one repository.
  await open("/agents/harbor/box-trial-9");
  await says("its page says it administers", /harbor\/host Admin/);
  await four("agent");
  await press(/^Change… box-trial-9's role in harbor\/host/);
  check(
    "Change… opens its role there",
    (await page.inputValue("#grant [name=login]")) === "harbor/box-trial-9" &&
      (await page.inputValue("#grant [name=permission]:checked")) === "admin",
    page.url(),
  );
  await four("agent-change");
  // A key it has through a repository is taken from the repository, where its name leads.
  await open("/agents/harbor/box-trial-9");
  await page
    .getByRole("link", { name: "TIDE_TABLES_KEY", exact: true })
    .click();
  await page.waitForURL("**/settings/keys/*");
  await says("the key's page says harbor/host has it", /harbor\/host/);
  check(
    "and it can be taken from there",
    (await page.getByRole("link", { name: /^Take.*harbor\/host/ }).count()) > 0,
    await page.locator("main").innerText(),
  );
  await four("agent-key");
  await open("/agents/harbor/box-trial-9");
  await press(/^Take away… harbor\/host/);
  await four("agent-asked");
  await press(/^Take harbor\/host away/);
  await says("it says it's gone", /has no role in harbor\/host now/);
  const role = await api(
    "GET",
    "/api/v3/repos/harbor/host/collaborators/harbor%2Fbox-trial-9/permission",
  );
  check(
    "and the repository agrees",
    !/"permission":"(admin|write)"/.test(role.text),
    role.text.slice(0, 300),
  );

  await open("/harbor/host/settings/keys");
  await four("repo-keys");
  await open("/agents/harbor/reviewer/again");
  await four("again");
}
