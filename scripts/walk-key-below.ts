// Giving an agent its key again with the box unticked takes the key from the agents it passed it to (githost/githost#388): the form
// says who before it's pressed, and the key's page says who afterward, for an organization's key and a repository's.
// On scripts/seed-team.ts's made-up team, where harbor/lead passed one on. Every key is made up, and nothing is sent.
//
//   SEED_ACCESS=1 node scripts/look.ts --walk scripts/walk-key-below.ts
import type { Walk } from "./look.ts";

const ORG = "/orgs/harbor/settings/keys";
const REPO = "/harbor/host/settings/keys";
const LEAD = "harbor/lead";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const main = page.locator("main");
  const text = async (): Promise<string> =>
    (await main.innerText()).replaceAll(/\s+/g, " ");
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
        const over = Number(
          await page.evaluate(
            "document.documentElement.scrollWidth - innerWidth",
          ),
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const box = page.getByRole("checkbox", { name: /use the key too$/ });
  /** The key's own page, from the list. */
  const find = async (list: string, name: string): Promise<string> => {
    await page.goto(base + list);
    await main.getByRole("link", { name, exact: true }).first().click();
    await page.waitForURL(/\/keys\/\d+/);
    return new URL(page.url()).pathname;
  };
  const put = async (
    path: string,
    token: string | undefined,
    what: string,
  ): Promise<void> => {
    const r = await fetch(base + path, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token ?? ""}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    check(what, r.ok, (await r.text()).slice(0, 300));
  };
  const again = async (
    what: string,
    key: string,
    lose: string,
  ): Promise<void> => {
    await page.goto(`${base}${key}?give=1`);
    const warns = `${LEAD} passed the key on. Give it to ${LEAD} again with this unticked, and ${lose} can't use it anymore.`;
    check(`${what}: ticked, it says nothing`, !(await text()).includes(warns));
    await box.uncheck();
    check(
      `${what}: unticked, it says who, before anybody is chosen`,
      (await text()).includes(warns),
      (await text()).slice(0, 2500),
    );
    await page.goto(
      `${base}${key}?${new URLSearchParams({ give: "1", to: LEAD }).toString()}`,
    );
    await box.uncheck();
    check(`${what}: and with it named`, (await text()).includes(warns));
    await four(`${what}-before`);
    await box.uncheck();
    await main.getByRole("button", { name: /^Give the key$/ }).click();
    await page.waitForURL(/did=gave/);
    const t = await text();
    check(
      `${what}: afterward it says who lost it`,
      t.includes(
        `It may not let agents below it use the key. So ${lose} can't use it anymore.`,
      ),
      t.slice(0, 1800),
    );
    check(`${what}: and they're gone from the page`, !/Passed on by/.test(t));
    await four(`${what}-after`);
    await page.goto(`${base}${key}?give=1&to=${encodeURIComponent(LEAD)}`);
    check(
      `${what}: with nobody left to lose it, it says nothing`,
      !(await text()).includes("passed the key on. Give"),
    );
  };

  await again(
    "org",
    await find(ORG, "CLOUDFLARE_API_TOKEN"),
    "harbor/reviewer, harbor/release-notes-2, and harbor/release-notes-check",
  );

  const at = "/api/repos/harbor/host/keys/DEPLOY_TOKEN/agents/";
  await put(at + encodeURIComponent(LEAD), seed.token, "lead is given one");
  await put(
    `/api/keys/DEPLOY_TOKEN/agents/${encodeURIComponent("harbor/team-pages")}`,
    seed.agents[LEAD],
    "and passes it on",
  );
  await again("repo", await find(REPO, "DEPLOY_TOKEN"), "harbor/team-pages");
}
