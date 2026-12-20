// New issue, signed in as mara on the seeded team (scripts/look.ts --walk): a type and a Project chosen on
// the form are on the issue it opens, and the type changes from the sidebar. Made-up names only.
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  for (const type of [
    { name: "Chore", description: "Upkeep nobody asked for", color: "gray" },
    {
      name: "Outage",
      description: "Something people rely on is down",
      color: "red",
    },
  ]) {
    const r = await fetch(`${base}/api/v3/orgs/harbor/issue-types`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ...type, is_enabled: true }),
    });
    if (!r.ok)
      throw new Error(`issue type: ${String(r.status)} ${await r.text()}`);
  }
  for (const title of ["Kiosk launch", "Spring upkeep"]) {
    await page.goto(`${base}/harbor/host/projects`);
    await page.getByText("New project", { exact: true }).first().click();
    await page.getByLabel("Project name").fill(title);
    await page.getByRole("button", { name: "Create project" }).click();
    await page.waitForURL(/\/projects\/\d+/);
  }

  const fill = async (): Promise<void> => {
    await page.goto(`${base}/harbor/host/issues/new`);
    await page.getByLabel("Title").fill("The lobby kiosk lost its network");
    await page
      .getByLabel("Description")
      .fill("It shows **Offline** since this morning.");
    // Each choice is behind its section's Edit, as on the issue page.
    const side = page.getByRole("complementary", { name: "Details" });
    const pick = async (
      section: string,
      role: "radio" | "checkbox",
      name: string,
    ): Promise<void> => {
      const sec = side.getByRole("region", { name: section });
      await sec.locator("summary").click();
      await sec.getByRole(role, { name }).check();
    };
    await pick("Type", "radio", "Outage");
    await pick("Projects", "checkbox", "Kiosk launch");
  };
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await fill();
      check(
        "Others waits behind Edit",
        !(await page.getByLabel("Others").first().isVisible()),
      );
      const wide = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`the form fits ${String(width)}`, wide <= 0, wide);
      check(
        "the sidebar says what's chosen",
        (
          await page.getByRole("region", { name: "Type" }).first().innerText()
        ).includes("Outage"),
      );
      await shot(`new-issue-${String(width)}-${colorScheme}`, true);
    }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.getByRole("button", { name: "Open issue" }).click();
  await page.waitForURL(/\/issues\/\d+/);
  const type = page.getByRole("region", { name: "Type" });
  check(
    "the issue has its type",
    (await type.innerText()).includes("Outage"),
    await type.innerText(),
  );
  check(
    "nothing was refused",
    !(await page.locator("main").innerText()).includes("wasn't added"),
  );
  await shot("new-issue-opened", true);
  check(
    "no line says it was opened",
    !(await page.locator("main").innerText()).includes("Opened issue"),
  );
  // The issue's own sidebar names the Project it's in, then adds it to another.
  const projects = page.getByRole("region", { name: "Projects" });
  await projects
    .getByRole("link", { name: "Kiosk launch", exact: true })
    .waitFor();
  check("the sidebar lists its Project", true);
  await projects.locator("summary").click();
  await projects.getByRole("checkbox", { name: "Spring upkeep" }).check();
  await projects.getByRole("button", { name: "Add to project" }).click();
  await page.waitForURL(/#side-projects$/);
  await page
    .getByRole("region", { name: "Projects" })
    .getByRole("link", { name: "Spring upkeep", exact: true })
    .waitFor();
  check("the sidebar adds it to another", true);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page
      .getByRole("region", { name: "Projects" })
      .scrollIntoViewIfNeeded();
    await shot(`issue-projects-${String(width)}-light`);
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  await type.getByText("Edit").click();
  await type.getByRole("radio", { name: "Chore" }).check();
  await type.getByRole("button", { name: "Apply type" }).click();
  await page.waitForURL(/done=|\/issues\/\d+$/);
  check(
    "the sidebar changes the type",
    (await page.getByRole("region", { name: "Type" }).innerText()).includes(
      "Chore",
    ),
  );

  await page.goto(`${base}/harbor/host/projects`);
  await page
    .getByRole("link", { name: "Kiosk launch", exact: true })
    .first()
    .click();
  await page
    .getByText("The lobby kiosk lost its network")
    .first()
    .waitFor({ state: "attached" });
  check("the project lists the issue", true);
  await shot("new-issue-project", true);

  // A pull request's sidebar has the same section, and adds it to a Project.
  const pull = seed.pulls["listing"];
  if (pull === undefined)
    throw new Error("the seed has no listing pull request");
  await page.goto(`${base}/harbor/host/pull/${String(pull)}`);
  const pullProjects = page.getByRole("region", { name: "Projects" });
  await pullProjects.locator("summary").click();
  await pullProjects.getByRole("checkbox", { name: "Kiosk launch" }).check();
  await pullProjects.getByRole("button", { name: "Add to project" }).click();
  await page.waitForURL(/#side-projects$/);
  await page
    .getByRole("region", { name: "Projects" })
    .getByRole("link", { name: "Kiosk launch", exact: true })
    .waitFor();
  check("a pull request's sidebar adds it to a Project", true);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page
      .getByRole("region", { name: "Projects" })
      .scrollIntoViewIfNeeded();
    await shot(`pull-projects-${String(width)}-light`);
  }
}
