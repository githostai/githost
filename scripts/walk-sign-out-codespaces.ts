// Signing out everywhere, with codespaces of one's own: the question says how many stop, the sign-in page after says
// so too, and Your codespaces lists them above the rest, to delete or put back as they were. Served without
// containers, so nothing comes up behind them. At phone and desktop widths, light and dark. Made-up people only.
//
//   node scripts/look.ts --walk scripts/walk-sign-out-codespaces.ts
import { signInAgain } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, context, base, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const main = async (): Promise<string> =>
    (await page.locator("main").first().innerText()).replace(/\s+/g, " ");
  const says = async (what: string, re: RegExp): Promise<void> => {
    const text = await main();
    check(what, re.test(text), text.slice(0, 900));
  };
  const four = async (name: string): Promise<void> => {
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
  const make = async (displayName: string): Promise<void> => {
    await page.goto(`${base}/codespaces/new?repo=harbor%2Fhost`);
    const named = page.locator("[name=displayName]");
    if ((await named.count()) > 0) await named.fill(displayName);
    await page.locator("form[data-cn] button[type=submit]").click();
    await page
      .waitForURL((u) => !u.pathname.endsWith("/codespaces/new"))
      .catch(() => undefined);
  };
  const leave = `${base}/settings/sign-in?confirm=sign-out-everywhere#everywhere`;

  // With none, the question says nothing of codespaces.
  await page.goto(leave);
  check(
    "with none, the question mentions none",
    !/codespaces? stop/i.test(await main()),
  );

  for (const n of ["tidemark", "ferry", "lantern"]) await make(n);
  await page.goto(`${base}/settings/sign-in#everywhere`);
  await says("the row says codespaces stop", /and stops your codespaces\./);
  await four("row");
  await page.goto(leave);
  await says(
    "the question says how many stop",
    /Your 3 codespaces stop.*Their files stay\. Once you sign in again, one press on Your codespaces puts them back as they were\./,
  );
  await four("question");
  await page.locator('button[value="sign-out-everywhere"]').click();
  await page.waitForLoadState("load");
  await says("the sign-in page says it", /any codespaces of yours stop/);
  await four("signed-out");

  await context.clearCookies();
  await context.addCookies([
    {
      name: "githost_session",
      value: await signInAgain(base, "mara"),
      url: base,
    },
  ]);
  await page.goto(`${base}/settings/agents?check=1`);
  await says("the agents page says it", /stay stopped until you put them back/);
  await page.goto(`${base}/codespaces`);
  await says(
    "it lists what was stopped",
    /Stopped when you were signed out everywhere.*nothing runs there until you put them back/,
  );
  check(
    "each has its own Put back and Delete",
    (await page
      .getByRole("button", { name: /^Put .* back as it was$/ })
      .count()) === 3 &&
      (await page.getByRole("link", { name: /^Delete / }).count()) >= 3,
  );
  await four("stopped");

  await page
    .getByRole("link", { name: /^Delete / })
    .first()
    .click();
  await page.waitForLoadState("load");
  await says("deleting one asks first", /Delete \S+\?/);
  await shot("delete-1440-light", true);
  await page.locator('main button[value="delete"]').click();
  await page.waitForLoadState("load");
  await page
    .getByRole("button", { name: /^Put .* back as it was$/ })
    .first()
    .click();
  await page.waitForLoadState("load");
  await says("one is back", / is (starting again|back, asleep as it was)\./);
  await four("one-left");
  await page.goto(`${base}/codespaces?select=1`);
  await shot("select-1440-light", true);
  await page.goto(`${base}/codespaces`);
  await page.getByRole("button", { name: /^Put .* back as it was$/ }).click();
  await page.waitForLoadState("load");
  check(
    "nothing is left stopped",
    !/Stopped when you were signed out/.test(await main()),
  );
  await four("back");
}
