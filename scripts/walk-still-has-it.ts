// A repository's Codespaces secret leaked: mara deletes it, sees which agents may still have it, and stops one
// (githost/githost#902). Their machines are made up (scripts/seed-machines.ts).
//
//   SEED_ACCESS=1 node scripts/look.ts --walk scripts/walk-still-has-it.ts
import type { Walk } from "./look.ts";

/** A stop takes a minute or two there. */
export const minutes = 10;

const SECRETS = "/harbor/program/settings/secrets/codespaces";
const NAME = "TIDE_STATION_TOKEN";
const HERE = ["gauge-reader", "station-check", "tide-notes"];
const NOWHERE = ["harbor-errands", "link-finder"];
const NOT = ["tide-archive", "berth-counter"];

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(30_000);
  /** The agents the line that says `words` names. */
  const named = async (words: string): Promise<string[]> => {
    const line = page.locator(".copies", { hasText: words });
    return (await line.count()) === 0
      ? []
      : (await line.first().locator("a").allInnerTexts()).toSorted();
  };
  const full = (names: readonly string[]) => names.map((n) => `harbor/${n}`);
  const asThey = async (when: string, here: readonly string[]) => {
    const likely = await named("probably have it");
    check(
      `${when}: those started for harbor/program`,
      likely.join() === full(here).join(),
      likely,
    );
    const could = await named("so they could have it");
    check(
      `${when}: those on a goal in words`,
      could.join() === full(NOWHERE).join(),
      could,
    );
    const said = (await page.locator(".copies").allInnerTexts()).join("\n");
    check(
      `${when}: not one that's off, nor one at work elsewhere`,
      NOT.every((n) => !said.includes(n)),
      said,
    );
  };

  const ask = `${base}${SECRETS}?confirm=delete&name=${NAME}`;
  await page.goto(ask);
  await asThey("asked", HERE);
  await shot("asked-1440-light");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.locator(".copies").first().scrollIntoViewIfNeeded();
  await shot("asked-390-dark");
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1440, height: 1000 });

  // One stopped first is off the list once its machine is.
  await page.goto(ask);
  await page.getByRole("link", { name: "harbor/gauge-reader" }).click();
  await page.waitForURL(/\/agents\/harbor\/gauge-reader/);
  await page.goto(`${page.url().split("?")[0] ?? ""}?confirm=stop#stop`);
  await shot("stop");
  await page
    .getByRole("button", { name: "Stop gauge-reader", exact: true })
    .click();
  await page.waitForLoadState();
  await shot("stopped");
  // Its machine is on until its session has ended, which the team's computer sees to a minute or two later.
  await page.goto(ask);
  await asThey("just stopped", HERE);
  for (let i = 0; i < 60; i++) {
    await page.goto(ask);
    const left = await named("probably have it");
    if (!left.includes("harbor/gauge-reader")) break;
    await page.waitForTimeout(5000);
  }
  await asThey("one stopped", HERE.slice(1));

  await page.getByRole("button", { name: `Delete ${NAME}` }).click();
  await page
    .getByText(`Secret ${NAME} deleted, but 4 agents may still have it.`)
    .waitFor();
  await asThey("deleted", HERE.slice(1));
  await shot("deleted");

  // The page opened afresh still names them: the organization's log hears of the delete within seconds.
  const lately = page.getByText("Deleted in the last day:");
  for (let i = 0; i < 30 && (await lately.count()) === 0; i++) {
    await page.waitForTimeout(1000);
    await page.goto(base + SECRETS);
  }
  await asThey("opened afresh", HERE.slice(1));
  await shot("lately-1440-light");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await shot("lately-390-dark");
}
