// Pages whose parts each save by themselves stop before one part's button loses what's changed in another
// (githost#388, lib/unsaved-parts.ts): a Project's settings, a repository's General page and an environment's.
//
//   node scripts/look.ts --walk scripts/walk-unsaved.ts
import type { Walk } from "./look.ts";

const SAID = "Your changes here aren't saved.";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const headers = {
    authorization: `Bearer ${seed.token}`,
    "content-type": "application/json",
  };
  const graphql = async <T>(query: string): Promise<T> => {
    const r = await fetch(`${base}/api/graphql`, {
      method: "POST",
      headers,
      body: JSON.stringify({ query }),
    });
    const got = (await r.json()) as { data?: T; errors?: unknown };
    if (got.data === undefined || got.errors !== undefined)
      throw new Error(JSON.stringify(got));
    return got.data;
  };
  const org = await graphql<{ organization: { id: string } }>(
    '{ organization(login: "harbor") { id } }',
  );
  const made = await graphql<{
    createProjectV2: { projectV2: { number: number } };
  }>(
    `mutation { createProjectV2(input: { ownerId: "${org.organization.id}", title: "Spring launch" }) { projectV2 { number } } }`,
  );
  const said = () => page.getByText(SAID);
  const four = async (name: string): Promise<void> => {
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await said().first().scrollIntoViewIfNeeded();
        check(
          `${name} fits ${String(width)}`,
          await page.evaluate<boolean>(
            "document.documentElement.scrollWidth <= document.documentElement.clientWidth",
          ),
        );
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
  };

  // A Project's README, with the name saved first.
  const project = `${base}/orgs/harbor/projects/${String(made.createProjectV2.projectV2.number)}/settings`;
  const readme = "What we ship in April, and who's on it.\n\nAsk in #launch.";
  await page.goto(project);
  await page.fill("#pjs-readme", readme);
  await page.fill("#pjs-title", "Spring launch, April");
  await page.locator('button[value="about"]').click();
  await said().waitFor();
  check(
    "the README is still there, its Save has focus, and nothing was sent",
    (await page.inputValue("#pjs-readme")) === readme &&
      (await page.evaluate<boolean>(
        "document.activeElement.value === 'readme' && document.activeElement.getAttribute('aria-describedby') !== null",
      )) &&
      page.url() === project,
    page.url(),
  );
  await four("project");
  // Saving the README now would lose the name, so that stops too. Pressed again, it goes on.
  await page.locator('button[value="readme"]').click();
  await page.waitForTimeout(500);
  check(
    "the name, changed too, is said when the README's Save is pressed",
    (await said().count()) === 1 &&
      (await page.evaluate<boolean>(
        "document.activeElement.value === 'about'",
      )),
  );
  await page.locator('button[value="readme"]').click();
  await page.waitForURL((u) => u.href !== project);
  check(
    "pressed again, it goes on",
    (await page.inputValue("#pjs-readme")) === readme &&
      (await page.inputValue("#pjs-title")) === "Spring launch",
  );
  // Nothing else changed: one press saves.
  await page.goto(project);
  await page.fill("#pjs-title", "Spring launch, April");
  await page.locator('button[value="about"]').click();
  await page.waitForURL((u) => u.href !== project);
  check(
    "with nothing else changed, one press saves",
    (await page.inputValue("#pjs-title")) === "Spring launch, April",
  );
  // Leaving with a README changed asks, in the browser's own words.
  await page.goto(project);
  await page.locator("#pjs-readme").pressSequentially(" More.");
  const asked: string[] = [];
  page.once("dialog", (d) => {
    asked.push(d.type());
    void d.dismiss();
  });
  await page.locator('main a[href*="fields/new"]').click();
  await page.waitForTimeout(500);
  check(
    "a link asks before the README goes",
    asked.join() === "beforeunload",
    asked,
  );
  check(
    "staying keeps it",
    (await page.inputValue("#pjs-readme")).includes("More."),
    await page.inputValue("#pjs-readme"),
  );
  page.once("dialog", (d) => void d.accept());

  // A repository's General page: a tick in one part, Save in another, by the keyboard too.
  const general = `${base}/harbor/host/settings`;
  await page.goto(general);
  await page.locator('[name="squash"]').click();
  await page.fill("#about-description", "The home of harbor's work");
  await page.press("#about-description", "Enter");
  await said().waitFor();
  await four("general");
  check("the tick waits", page.url() === general, page.url());

  // An environment's: who may approve, with the wait saved first.
  const env = "/harbor/host/settings/environments/production";
  await fetch(`${base}/api/v3/repos/harbor/host/environments/production`, {
    method: "PUT",
    headers,
    body: "{}",
  });
  await page.goto(base + env);
  await page.locator('[name="self"]').click();
  await page.fill("#env-wait", "30");
  await page.press("#env-wait", "Enter");
  await said().waitFor();
  await four("environment");
}
