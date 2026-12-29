// `node scripts/look.ts --walk scripts/walk-environment-variables.ts`: somebody gives staging and production different
// addresses, changes one, and finds from the repository's own page which environment holds what (githost#420).
import type { Walk } from "./look.ts";

const REPO = "mara/walk-tide-site";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(30_000);
  const main = page.locator("main");
  const send = async (method: string, path: string, body: unknown) => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    check(`${method} ${path}`, r.ok, r.status);
  };
  const looks = async (name: string) => {
    for (const [width, colorScheme] of [
      [1440, "light"],
      [390, "dark"],
    ] as const) {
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
  const says = async (what: string, re: RegExp) => {
    const t = (await main.innerText()).replace(/\s+/g, " ");
    check(what, re.test(t), t.slice(0, 1500));
  };

  await send("POST", "/user/repos", {
    name: REPO.split("/")[1],
    private: true,
    auto_init: true,
  });
  for (const e of ["production", "staging"])
    await send("PUT", `/repos/${REPO}/environments/${e}`, {});
  await send("POST", `/repos/${REPO}/actions/variables`, {
    name: "REGION",
    value: "us-east",
  });

  await page.goto(`${base}/${REPO}/settings/actions`);
  await says("no environment holds anything", /No environment holds/);
  await main
    .locator("#environments")
    .getByRole("link", { name: "Environments" })
    .click();
  await main.getByRole("link", { name: "staging", exact: true }).click();
  await looks("environment-empty");
  await main.getByRole("link", { name: "Add variables" }).click();
  await page.waitForURL(/\/staging\/variables$/);
  await looks("none");
  for (const [name, value] of [
    ["app_url", "https://staging.tides.example.com"],
    ["region", "eu-west"],
  ] as const) {
    await main.getByRole("link", { name: "New variable" }).click();
    await main.getByLabel("Name").fill(name);
    await main.getByLabel("Value").fill(value);
    if (name === "app_url") await looks("new");
    await main.getByRole("button", { name: "Add variable" }).click();
    await page.waitForURL(/[?&]done=/);
  }
  await says(
    "both are listed, in capitals",
    /REGION is saved\. Jobs that deploy to staging.*APP_URL.*staging\.tides.*REGION.*eu-west/,
  );
  await looks("listed");
  await main.getByRole("link", { name: "Delete REGION" }).click();
  await looks("delete");
  await main.getByRole("link", { name: "Cancel" }).click();
  await page.goto(`${base}/${REPO}/settings/environments/staging`);
  await looks("environment");
  await page.goto(`${base}/${REPO}/settings/actions`);
  await says(
    "the repository's page says what staging holds",
    /In environments.*staging.*Variables: APP_URL, REGION/,
  );
  await looks("actions");
}
