// A wrong name typed to confirm a deletion (components/TypeName.astro): the same confirmation is still open, the box is in
// view with the cursor in it and what was typed, and it says why nothing happened.
//
//   node scripts/look.ts --walk scripts/walk-type-name.ts
import type { Walk } from "./look.ts";

export default async function walk({
  page,
  base,
  seed,
  check,
  shot,
}: Walk): Promise<void> {
  const ask = async <T>(query: string): Promise<T> => {
    const r = await fetch(`${base}/api/graphql`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ query }),
    });
    return ((await r.json()) as { data: T }).data;
  };
  const org = await ask<{ organization: { id: string } }>(
    '{ organization(login: "harbor") { id } }',
  );
  const made = await ask<{
    createProjectV2: { projectV2: { number: number } };
  }>(
    `mutation { createProjectV2(input: { ownerId: "${org.organization.id}", title: "Tide tables" }) { projectV2 { number } } }`,
  );
  const project = String(made.createProjectV2.projectV2.number);
  const each = [
    ["repo-delete", "/harbor/host/settings?confirm=delete#danger", "host"],
    ["org-delete", "/orgs/harbor/settings?confirm=delete#danger", "harbour"],
    [
      "project-delete",
      `/orgs/harbor/projects/${project}/settings?confirm=delete#danger`,
      "Tides",
    ],
  ] as const;
  for (const [name, path, wrong] of each)
    for (const [width, mood] of [
      [390, "light"],
      [1440, "dark"],
    ] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme: mood });
      await page.goto(base + path);
      const box = page.locator('.confirm input[name="verify"]');
      await box.fill(wrong);
      // By keyboard, as well as by its button.
      if (width === 390)
        await page.locator('.confirm button[type="submit"]').last().click();
      else await box.press("Enter");
      await page.waitForURL(/typed=/);
      await page.waitForTimeout(600);
      const at = await page.evaluate<{
        inView: boolean;
        focused: boolean;
        value: string;
        why: string;
      }>(`(() => {
        const b = document.querySelector('.confirm input[name="verify"]');
        const w = document.querySelector(".type-name-wrong");
        const r = b.getBoundingClientRect();
        const s = w.getBoundingClientRect();
        return { inView: r.top >= 0 && s.bottom <= innerHeight, focused: document.activeElement === b, value: b.value, why: w.textContent };
      })()`);
      check(
        `${name}-${String(width)}: the box says why, in view, with what was typed`,
        at.inView &&
          at.focused &&
          at.value === wrong &&
          at.why.includes("exactly. Nothing was deleted."),
        at,
      );
      await shot(`${name}-${String(width)}-${mood}`);
    }
}
