// An issue's Projects in its sidebar, signed in as mara on the seeded team (scripts/look.ts --walk):
// added to two Projects at once with its checkboxes, each showing "No Status" until it's placed, then
// its Status in one set from a menu opened in place, then taken out of one by Save, at 1440 and 390, light and dark. Made-up words.
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const issue = Object.values(seed.issues)[0];
  if (issue === undefined) throw new Error("the seed has no issue");
  for (const title of [
    "Kiosk launch",
    "Spring upkeep",
    "Harbor lights",
    "Night ferry",
    "Dock signs",
    "Tide tables",
  ]) {
    await page.goto(`${base}/harbor/host/projects`);
    await page.getByText("New project", { exact: true }).first().click();
    await page.getByLabel("Project name").fill(title);
    await page.getByRole("button", { name: "Create project" }).click();
    await page.waitForURL(/\/projects\/\d+/);
  }
  const here = `${base}/harbor/host/issues/${String(issue)}`;
  const section = () => page.getByRole("region", { name: "Projects" });
  const four = async (name: string): Promise<void> => {
    for (const colorScheme of ["light", "dark"] as const)
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await section().scrollIntoViewIfNeeded();
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  // Two at once, by their checkboxes.
  await page.goto(here);
  await section().locator("summary").click();
  await section().getByRole("checkbox", { name: "Kiosk launch" }).check();
  await section().getByRole("checkbox", { name: "Spring upkeep" }).check();
  check(
    "None yet is hidden while its boxes are open",
    !(await section().getByText("None yet").isVisible()),
  );
  await four("side-projects-edit");
  await section().getByRole("button", { name: "Save" }).click();
  await page.waitForURL(/#side-projects$/);
  check(
    "it says both were added",
    (await page.locator("main").innerText()).includes("Added to 2 projects."),
  );
  const listed = await section().innerText();
  check(
    "each reads No Status until it's placed",
    (listed.match(/No Status/g) ?? []).length === 2,
    listed,
  );

  // The Status in Kiosk launch, from its menu, in place.
  const status = section().getByRole("link", {
    name: /Status in Kiosk launch/,
  });
  await status.click();
  const menu = section().getByRole("list", { name: "Status in Kiosk launch" });
  await menu.waitFor();
  check("the menu opens in place", page.url().startsWith(here));
  check(
    "it starts on No Status",
    (await menu
      .getByRole("button", { name: "No Status" })
      .getAttribute("aria-pressed")) === "true",
  );
  await four("side-projects-menu");
  await page.keyboard.press("Escape");
  check("Escape closes it", !(await menu.isVisible()));
  await status.click();
  await menu.getByRole("button", { name: "In Progress" }).click();
  await page.waitForURL(/#side-projects$/);
  const after = await section().innerText();
  check("its Status is set", after.includes("In Progress"), after);
  check(
    "it says what it did",
    (await page.locator("main").innerText()).includes(
      "Status: In Progress, in Kiosk launch.",
    ),
  );
  await four("side-projects-set");

  // Save takes it out of a Project left unchecked, and keeps the other.
  await section().locator("summary").click();
  await section().getByRole("checkbox", { name: "Spring upkeep" }).uncheck();
  await section().getByRole("button", { name: "Save" }).click();
  await page.waitForURL(/#side-projects$/);
  check(
    "it says one was removed",
    (await page.locator("main").innerText()).includes(
      "Removed from 1 project.",
    ),
  );
  check(
    "Spring upkeep is gone and Kiosk launch stays",
    (await section()
      .getByRole("link", { name: "Spring upkeep", exact: true })
      .count()) === 0 &&
      (await section()
        .getByRole("link", { name: "Kiosk launch", exact: true })
        .count()) === 1,
  );

  // Six changes at once is one past what Save makes: the box says so, and Save waits.
  await section().locator("summary").click();
  for (const title of [
    "Spring upkeep",
    "Harbor lights",
    "Night ferry",
    "Dock signs",
    "Tide tables",
  ])
    await section().getByRole("checkbox", { name: title }).check();
  await section().getByRole("checkbox", { name: "Kiosk launch" }).uncheck();
  const most = section().locator("[data-projects-most]");
  check(
    "six changes are said in the box",
    (await most.innerText()).includes("up to 5 projects at a time"),
    await most.innerText(),
  );
  check(
    "and Save waits",
    await section().getByRole("button", { name: "Save" }).isDisabled(),
  );
  await four("side-projects-most");
  await section().getByRole("checkbox", { name: "Kiosk launch" }).check();
  check(
    "five is fine again",
    (await most.innerText()) === "" &&
      (await section().getByRole("button", { name: "Save" }).isEnabled()),
  );
}
