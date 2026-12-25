// One agent "and nobody else", until a day, on a made-up team with more agents than a list holds (githost/githost#388): what
// somebody sets while saving a key is still there when they give it, whether they name the agent at once or later, and
// the key's page still says it afterward. Every key is made up, and nothing is sent.
//
//   node scripts/look.ts --walk scripts/walk-key-limits.ts
import type { Walk } from "./look.ts";

const KEYS = "/orgs/harbor/settings/keys";
const AGENT = "harbor/shots-lead";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(30_000);
  const main = page.locator("main");
  const text = async (): Promise<string> =>
    (await main.innerText()).replaceAll(/\s+/g, " ");
  const says = async (what: string, re: RegExp): Promise<void> => {
    const t = await text();
    check(what, re.test(t), t.slice(0, 1500));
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
  const press = async (name: RegExp): Promise<void> => {
    await main
      .getByRole("button", { name })
      .or(main.getByRole("link", { name }))
      .first()
      .click();
    await page.waitForLoadState("load");
    await page.waitForTimeout(400);
  };
  const passes = page.getByRole("checkbox", { name: /use the key too$/ });
  const fill = async (name: string): Promise<void> => {
    await page.goto(`${base}${KEYS}/new`);
    await page.fill("#key-name", name);
    await page.fill("#key-hosts", "api.prints.example");
    await page.locator("[name=requests]").fill("POST /v1/orders");
    await passes.uncheck();
    await page.fill("#key-until", "2031-01-31");
    await page.fill("#key-key", "not-a-real-key-1");
  };
  /** The agent, found by a part of its name. */
  const find = async (box: string): Promise<void> => {
    await page.locator(box).pressSequentially("shots-l", { delay: 40 });
    const row = page.getByRole("option", { name: /shots-lead/ }).first();
    await row.waitFor();
    // A press on a list that has only just changed is let go, so nobody takes a row that moved under them.
    await page.waitForTimeout(800);
    await row.click();
    check(`${box} has the agent`, (await page.inputValue(box)) === AGENT);
  };

  await fill("LATER_KEY");
  await press(/^Save$/);
  await says(
    "saved for nobody, it says what goes along",
    /its last day, January 31, 2031, and that agents below may not use it/,
  );
  await four("saved-for-nobody");
  await press(/^Give it to an agent$/);
  const kept = async (when: string): Promise<void> =>
    check(
      `${when}, the day and the no are there`,
      (await page.inputValue("#key-until")) === "2031-01-31" &&
        !(await passes.isChecked()),
    );
  await kept("as the form opens");
  await press(/^Cancel$/);
  await press(/^Give it to an agent$/);
  await kept("canceled and opened again");
  await find("#key-agent");
  await four("give-starts");
  await press(/^See who could use the key$/);
  await kept("once it's shown who could use it");
  await four("give-who");
  await press(/^Give the key$/);
  await page.goto(page.url().split("?")[0] ?? base);
  const row = /Until January 31, 2031 · May not pass it on/;
  await says("its page still says both, once the message is gone", row);
  await four("given");

  await fill("NOW_KEY");
  await find("#key-to");
  await four("new");
  // A picture in another color scheme may draw the page anew, and a pasted key is never put back.
  await page.fill("#key-key", "not-a-real-key-1");
  await press(/^Save$/);
  await says("named as it's saved, it has both", row);
  await page.goto(`${base}${KEYS}`);
  await says(
    "the list says until when, without opening either",
    /shots-lead (\(agent\) )?until January 31, 2031.*shots-lead (\(agent\) )?until January 31, 2031/,
  );
  await four("list");
}
