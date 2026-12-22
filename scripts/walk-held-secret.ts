// Holding a Codespaces secret back from the page (githost/githost#272, #757), for
// `node scripts/look.ts --walk scripts/walk-held-secret.ts /settings/codespaces`: only Claude's credentials can be. One
// starts held back for a person and an organization, and a host with a wildcard is refused beside the box; any other
// name says its value can be read, and leads to a saved key that starts with the name; and a repository's form points
// to Keys too. Only made-up names and values, and nothing is saved.
import type { Walk } from "./look.ts";

export default async function walk({
  page,
  base,
  shot,
  check,
}: Walk): Promise<void> {
  page.setDefaultTimeout(20_000);
  const main = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const save = page.locator('button[name="action"][value="save"]');
  const views = async (name: string): Promise<void> => {
    for (const [width, colorScheme] of [
      [1440, "light"],
      [390, "dark"],
      [1440, "dark"],
      [390, "light"],
    ] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(300);
      const over = Number(
        await page.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        ),
      );
      check(`${name} fits at ${String(width)}-${colorScheme}`, over <= 0, over);
      const held = page.locator(".secret-held");
      if (await held.isVisible()) await held.scrollIntoViewIfNeeded();
      await shot(`${name}-${String(width)}-${colorScheme}`);
      if (width === 390) {
        await save.scrollIntoViewIfNeeded();
        await shot(`${name}-${String(width)}-${colorScheme}-end`);
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const held = page.locator('input[name="held"][value="1"]');
  const hosts = page.locator("#secret-hosts");
  const value = "made-up-" + "v".repeat(24);

  for (const [whose, at, keys] of [
    ["yours", "/settings/codespaces/secrets/new", "/settings/keys/new"],
    [
      "organization",
      "/orgs/harbor/settings/secrets/codespaces/new",
      "/orgs/harbor/settings/keys/new",
    ],
  ] as const) {
    await page.goto(base + at);
    check(
      `${whose}: with no name, nothing offers to hold it back`,
      !(await held.isVisible()),
    );
    await page.locator("#secret-name").fill("ANTHROPIC_API_KEY");
    check(
      `${whose}: a Claude key starts held back to Anthropic`,
      (await held.isChecked()) &&
        (await hosts.isVisible()) &&
        (await hosts.inputValue()) === "api.anthropic.com",
    );
    await views(`${whose}-claude`);
    await page.locator("#secret-value").fill(value);
    await hosts.fill("*.example.com");
    await save.click();
    await page.locator("#secret-hosts-why").waitFor();
    check(
      `${whose}: a wildcard is refused beside the box, which keeps it`,
      (await hosts.inputValue()) === "*.example.com" &&
        (await held.isChecked()),
      await page.locator("#secret-hosts-why").innerText(),
    );
    await page.locator("#secret-name").fill("WEATHER_API_KEY");
    check(
      `${whose}: another name isn't offered it`,
      !(await held.isVisible()) && /can read it/.test(await main()),
      await main(),
    );
    check(
      `${whose}: what's said of codespaces is said of the new name`,
      !/It isn't set in/.test(await main()),
      await main(),
    );
    check(
      `${whose}: nothing of Claude's key beside another name`,
      !/ANTHROPIC_API_KEY/.test(await main()),
      await main(),
    );
    await views(`${whose}-other`);
    await page.getByRole("link", { name: "save a key" }).click();
    await page.waitForLoadState("load");
    const to = new URL(page.url());
    check(
      `${whose}: it leads to a key that starts with the name`,
      to.pathname === keys &&
        (await page.locator("#key-name").inputValue()) === "WEATHER_API_KEY",
      to.pathname + to.search,
    );
  }
  // A link from before that asks for another name to be held back.
  await page.goto(
    `${base}/settings/codespaces/secrets/new?name=WEATHER_API_KEY&held=1&hosts=api.example.com`,
  );
  check(
    "a link that asks for it is told it can't be, and where to go",
    /can't be held back here.*save it as a key/.test(await main()),
    await main(),
  );
  await views("yours-asked");

  await page.goto(`${base}/harbor/host/settings/secrets/codespaces/new`);
  check("a repository's doesn't offer it", (await held.count()) === 0);
  await views("repository-new");
  await page.getByRole("link", { name: "save a key" }).click();
  check(
    "and leads to a key",
    /\/harbor\/host\/settings\/keys\/new$/.test(new URL(page.url()).pathname),
    page.url(),
  );
}
