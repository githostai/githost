// What a new agent may do in the repositories named for it, chosen as it's made (githost/githost#557), for
// `node scripts/look.ts --walk scripts/walk-557-role.ts`, signed in as mara. Only made-up people and repositories.
import type { Walk } from "./look.ts";

export const minutes = 12;

export default async function walk({
  page,
  base,
  shot,
  check,
}: Walk): Promise<void> {
  page.setDefaultTimeout(45_000);
  const make = `${base}/settings/agents?new=1`;
  const main = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const summary = page.locator("[data-na-role] > summary");
  await page.goto(`${base}/new`);
  await page.getByLabel("Repository name").fill("tide-notes");
  await page.getByRole("button", { name: "Create repository" }).click();
  await page.waitForURL(/\/mara\/tide-notes$/);
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await page.goto(make);
      await shot(`form-${String(width)}-${colorScheme}`);
      await summary.click();
      await page.locator('input[name="gives"][value="read"]').check();
      await shot(`chosen-${String(width)}-${colorScheme}`);
      const over = await page.evaluate(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`fits ${String(width)}`, Number(over) <= 0, over);
    }
  // Left alone, it's Write, and nothing had to be opened.
  const create = async (login: string): Promise<void> => {
    await page.locator("#agent-login").fill(login);
    await page.locator('input[name="repo"]').first().fill("mara/tide-notes");
    await page.getByRole("button", { name: "Create agent" }).click();
    await page.waitForURL(new RegExp(`/agents/mara/${login}`));
  };
  await page.goto(make);
  const said = (await summary.innerText()).replace(/\s+/g, " ");
  check(
    "the line says Write, and what that is",
    said.includes("Write. It can change any file"),
    said,
  );
  await create("scribe");
  check(
    "scribe writes there",
    (await main()).includes("Writes in mara/tide-notes"),
    (await main()).slice(0, 700),
  );
  await page.goto(make);
  await summary.click();
  await page.locator('input[name="gives"][value="read"]').check();
  await summary.click();
  const folded = (await summary.innerText()).replace(/\s+/g, " ");
  check(
    "folded again, the line says what was chosen",
    folded.includes("Read. It can read and comment."),
    folded,
  );
  await create("reviewer");
  check(
    "reviewer reads there",
    (await main()).includes("Only reads or triages in mara/tide-notes"),
    (await main()).slice(0, 700),
  );
  await shot("next-step");
  // A refused form keeps the choice.
  await page.goto(make);
  await summary.click();
  await page.locator('input[name="gives"][value="triage"]').check();
  await page.locator("#agent-login").fill("sorter");
  await page.locator('input[name="repo"]').first().fill("mara/nowhere");
  await page.getByRole("button", { name: "Create agent" }).click();
  await page.getByText("sorter isn't made yet.").waitFor();
  check(
    "a refused form keeps Triage",
    await page.locator('input[name="gives"][value="triage"]').isChecked(),
  );
  await shot("refused");
  // The same choices where a repository is added later.
  await page.goto(`${base}/agents/mara/reviewer?add=1`);
  await shot("add-repository");
}
