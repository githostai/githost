// The owner of a program with dozens of agents finds who has which key and what one agent may do, and takes either away
// (githost#902), as mara on the seeded team at that size: one key taken from everybody who has it, and one agent kept
// out of one repository. Each page is looked at on a desktop and a phone, light and dark.
//
//   SEED_ACCESS=1 node scripts/look.ts --walk scripts/walk-who-can.ts

import type { Walk } from "./look.ts";
import { goBack, remembering } from "./remembering.ts";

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
  await says(
    "it names the repository that keeps keys of its own, with how many",
    /Saved in one repository.*harbor\/host \d+ keys?/,
  );
  check(
    "and leads to its keys",
    (await page
      .getByRole("link", { name: "harbor/host", exact: true })
      .last()
      .getAttribute("href")) === "/harbor/host/settings/keys",
  );
  await four("keys");
  await press(/^CLOUDFLARE_API_TOKEN/);
  await four("key");
  await press(/^Take it from everyone/);
  await says(
    "it says what taking it does",
    /The next use of it fails for 19 agents.*Used it in the last 7 days:/,
  );
  await four("key-asked");
  await press(/^Take CLOUDFLARE_API_TOKEN from everyone/);
  await says("it says it's done", /Taken from everyone/);
  const said = await page.getByText("Taken from everyone.").boundingBox();
  check(
    "and that's on the screen, not above it",
    said !== null && said.y >= 0 && said.y < 900,
    said,
  );
  await says("and who it was taken from", /You took it from 19 agents/);
  await page.getByText("Who had it", { exact: true }).click();
  check(
    "it offers to replace the key before giving it out again",
    (await page.locator("#who .key-foot a").first().innerText()).trim() ===
      "Replace it",
  );
  await four("key-taken");
  await open("/agents/harbor/lead");
  await says("lead's page no longer has it", /^(?!.*CLOUDFLARE_API_TOKEN)/);
  await says("and still has the other", /TIDE_TABLES_KEY/);
  await four("agent-lead");

  // One agent, one repository, come to from the repository's list.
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
  await says(
    "the question says which key goes with the repository",
    /request\. It loses TIDE_TABLES_KEY, which it had only there\. You/,
  );
  await four("agent-asked");
  await remembering(w.context, async (own) => {
    await own.setViewportSize({ width: 390, height: 844 });
    const text = async () =>
      (await own.locator("main").innerText()).replace(/\s+/g, " ");
    // From memory, unless the page was read again: then the mark on it is gone.
    const kept = async () =>
      (await own.evaluate("window.wasHere === true")) === true;
    // By links, as a person goes: Chrome keeps a page they leave by one, even one that says no-store, and reads again
    // one that a script opened.
    const follow = async (name: string) => {
      await own
        .locator("main")
        .getByRole("link", { name, exact: true })
        .first()
        .click();
      await own.waitForURL((at) => at.pathname === `/agents/${name}`);
      await own.waitForLoadState("load");
    };
    await own.goto(`${base}/harbor/host/settings/access`);
    await own.fill("input[name=find]", "box-trial-9");
    await own.keyboard.press("Enter");
    await own.waitForURL(/[?&]find=box-trial-9/);
    await own.waitForLoadState("load");
    const list = own.url();
    await own.evaluate("window.wasHere = true");
    check("the list has it", (await text()).includes("harbor/box-trial-9"));
    await follow("harbor/box-trial-9");
    await goBack(own);
    await own.waitForTimeout(1500);
    check(
      "with nothing changed, Back shows the list from memory",
      own.url() === list && (await kept()),
      {
        at: own.url(),
        why: await own.evaluate(
          "JSON.stringify(performance.getEntriesByType('navigation')[0].notRestoredReasons ?? null)",
        ),
      },
    );
    await follow("harbor/box-trial-9");
    await own
      .locator("main")
      .getByRole("link", { name: /^Take away… harbor\/host/ })
      .or(
        own
          .locator("main")
          .getByRole("button", { name: /^Take away… harbor\/host/ }),
      )
      .first()
      .click();
    await own
      .locator("main")
      .getByRole("button", { name: /^Take harbor\/host away/ })
      .click();
    await own.getByText("has no role in harbor/host now").waitFor();
    check(
      "it says it's gone",
      /has no role in harbor\/host now/.test(await text()),
      (await text()).slice(0, 600),
    );
    for (let i = 0; i < 6 && own.url() !== list; i++) {
      await goBack(own);
      await own.waitForTimeout(2500);
    }
    check(
      "and going back to the list, it isn't there",
      own.url() === list && !(await text()).includes("harbor/box-trial-9"),
      { at: own.url(), text: (await text()).slice(0, 600) },
    );
    await shot("back-to-collaborators", true, own);

    // Something begun with no words typed, a role chosen: the page stays as it was left, though the tab changed something since.
    await own.goto(
      `${base}/harbor/host/settings/access?add=1&find=box-trial-8`,
    );
    const other = own
      .locator("main input[type=radio][name=permission]:not(:checked)")
      .first();
    const chosen = await other.inputValue();
    // By its value from here on: once chosen, it's no longer the first that isn't.
    const choice = own.locator(
      `main input[type=radio][name=permission][value="${chosen}"]`,
    );
    await choice.check({ force: true });
    await own.evaluate("window.wasHere = true");
    await follow("harbor/box-trial-8");
    await own.evaluate(
      "sessionStorage.setItem('githost:changed', String(Date.now()))",
    );
    await goBack(own);
    await own.waitForTimeout(1500);
    check(
      "a role chosen and not saved is still chosen after Back",
      (await kept()) && (await choice.isChecked()),
      { at: own.url(), chosen },
    );
  });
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
