// A secret held back from the page (githost/githost#272), for
// `node scripts/look.ts --walk scripts/walk-held-secret.ts /settings/codespaces`: a person saves one, held back to a
// host, and its list and its own form say where it goes; a host with a wildcard is refused beside the box; a Claude
// key typed by hand starts held back, for an organization too; and a repository's form points to Keys instead. Only
// made-up names and values.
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
      if ((await held.count()) > 0) await held.scrollIntoViewIfNeeded();
      await shot(`${name}-${String(width)}-${colorScheme}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const held = page.locator('input[name="held"][value="1"]');
  const hosts = page.locator("#secret-hosts");
  const save = page.locator('button[name="action"][value="save"]');
  const value = "made-up-" + "v".repeat(24);

  await page.goto(`${base}/settings/codespaces/secrets/new`);
  check("a new one starts not held back", !(await held.isChecked()));
  await page.locator("#secret-name").fill("WEATHER_API_KEY");
  await page.locator("#secret-value").fill(value);
  await page.locator('input[name="agents"][value="all"]').check();
  await held.check();
  await hosts.fill("*.example.com");
  await save.click();
  await page.locator("#secret-hosts-why").waitFor();
  check(
    "a wildcard is refused beside the box, which keeps it",
    (await hosts.inputValue()) === "*.example.com" && (await held.isChecked()),
    await page.locator("#secret-hosts-why").innerText(),
  );
  await views("yours-refused");
  await hosts.fill("api.example.com");
  await page.locator("#secret-value").fill(value);
  await save.click();
  await page.waitForURL((url) => url.pathname === "/settings/codespaces");
  check(
    "the list says where it goes",
    /never sees it\. githost puts it in only on requests to api\.example\.com/.test(
      await main(),
    ),
    await main(),
  );
  check(
    "for no repository, it says nobody gets it",
    (await page.locator("main").innerText()).split("No repository is chosen")
      .length === 3,
  );
  await views("yours-saved");
  await page.goto(`${base}/settings/codespaces/secrets/WEATHER_API_KEY/edit`);
  check(
    "its own form has it held back, to that host",
    (await held.isChecked()) &&
      (await hosts.inputValue()) === "api.example.com",
  );
  await views("yours-edit");
  await save.click();
  await page.waitForURL((url) => url.pathname === "/settings/codespaces");
  check(
    "saved unchanged, it's still held back",
    /only on requests to api\.example\.com/.test(await main()),
  );
  // A new host takes the value again.
  await page.goto(`${base}/settings/codespaces/secrets/WEATHER_API_KEY/edit`);
  await hosts.fill("api.example.com\nother.example.com");
  await save.click();
  await page.locator("#secret-value-why").waitFor();
  check(
    "another host asks for the value",
    true,
    await page.locator("#secret-value-why").innerText(),
  );

  await page.goto(`${base}/orgs/harbor/settings/secrets/codespaces/new`);
  await page.locator("#secret-name").fill("ANTHROPIC_API_KEY");
  check(
    "an organization's Claude key starts held back to Anthropic",
    (await held.isChecked()) &&
      (await hosts.inputValue()) === "api.anthropic.com",
  );
  await page.locator("#secret-name").fill("WEATHER_API_KEY");
  check("another name doesn't", !(await held.isChecked()));
  await held.check();
  await hosts.fill("api.example.com");
  await views("organization-new");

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
