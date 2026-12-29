// An issue names the agent somebody started on it, though it was never assigned (githost#1194): ines, with nothing to run
// an agent on, makes one from the issue's page and presses Start, and looks at the issue again. Then mara looks at an
// issue one of her agents is at work on.
//
//   node scripts/look.ts --walk scripts/walk-issue-names-its-agent.ts
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check, context } = w;
  page.setDefaultTimeout(45_000);
  const assignees = async (): Promise<string> =>
    (
      await page
        .locator('[aria-labelledby="side-assignees"]')
        .first()
        .innerText()
    )
      .replace(/\s+/g, " ")
      .replaceAll("’", "'");
  const shots = async (name: string): Promise<void> => {
    for (const colorScheme of ["light", "dark"] as const)
      for (const width of [1440, 390]) {
        await page.emulateMedia({ colorScheme });
        await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  /** The issue's Assignees once they say `want`, 30 seconds at most: the home hears of it a moment later. */
  const says = async (
    what: string,
    path: string,
    want: RegExp,
  ): Promise<void> => {
    let saw = "";
    for (let i = 0; i < 30; i++) {
      await page.goto(base + path);
      saw = await assignees();
      if (want.test(saw)) break;
      await page.waitForTimeout(1_000);
    }
    check(what, want.test(saw), saw);
  };

  // One of mara's at work on an issue.
  const floor = `/harbor/host/issues/${String(seed.issues["floor"])}`;
  await page.goto(base + floor);
  check("a seeded issue's Assignees", true, await assignees());
  await shots("at-work");

  const admin = async (
    method: string,
    path: string,
    token: string,
    body: unknown,
  ): Promise<unknown> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${method} ${path}: ${String(r.status)}`);
    return r.json().catch(() => null);
  };
  await admin("PUT", "/api/admin/accounts/ines", seed.token, { token: false });
  const link = await admin("POST", "/api/admin/signin/links", seed.session, {
    login: "ines",
  });
  const url =
    typeof link === "object" && link !== null && "url" in link
      ? String(link.url)
      : "";
  const ines = await signInByLink(base, url, "ines", "ines");
  await context.addCookies([
    { name: "githost_session", value: ines.session, url: base },
  ]);

  await page.goto(`${base}/new`);
  await page.getByLabel("Repository name").fill("tide-tables");
  await page.getByRole("button", { name: "Create repository" }).click();
  await page.waitForURL(/\/ines\/tide-tables$/);
  await page.goto(`${base}/ines/tide-tables/issues/new?blank=1`);
  await page.locator('[name="title"]').fill("List the harbors with tables");
  await page.locator("form.new-issue button[type=submit]").first().click();
  await page.waitForURL(/\/issues\/\d+/);
  const issue = new URL(page.url()).pathname;
  const before = await assignees();
  check(
    "nobody is on it yet",
    before.includes("No one assigned") && !before.includes("tide-keeper"),
    before,
  );

  await page.getByRole("link", { name: "Start a new agent on it" }).click();
  await page.locator("#agent-login").fill("tide-keeper");
  await page.locator('button[value="create"]').click();
  await page.locator("form[data-start-form]").waitFor();
  const form = page.url();
  await says(
    "made, and not started, it isn't on the issue",
    issue,
    /^(?!.*tide-keeper).*No one assigned/,
  );
  await page.goto(form);
  await page
    .locator("form[data-start-form]")
    .getByRole("button", { name: /^Start/ })
    .click();
  await page.waitForURL(/waits=1/);
  await says(
    "started, the issue names it, and says why it can't begin",
    issue,
    /tide-keeper.*Started on this\. It can't begin yet: it has no way to use Claude\./,
  );
  await page.setViewportSize({ width: 390, height: 844 });
  const facts = (await page.locator(".issue-facts").innerText()).replace(
    /\s+/g,
    " ",
  );
  check(
    "and on a phone, the line under the title names it",
    facts.includes("Started on it: tide-keeper"),
    facts,
  );
  await shots("waits");
}
