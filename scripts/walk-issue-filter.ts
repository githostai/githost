// The issues list's filter box (#355), as mara meets it on the seeded harbor/host (scripts/look.ts
// --walk): the box shows the list's filters as a query; a word typed into it, with a label from the
// menu, lists search's matches, and the Closed tab keeps what was typed. At 1440 and 390, light and dark.
import type { Walk } from "./look.ts";

const REPO = "harbor/host";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const res = await page.request.fetch(
    `${base}/api/v3/repos/${REPO}/issues?state=open&per_page=50`,
    {
      headers: {
        authorization: `Bearer ${seed.token}`,
        accept: "application/vnd.github+json",
      },
    },
  );
  const open = (await res.json()) as {
    title: string;
    pull_request?: unknown;
    labels: { name: string }[];
    assignees: { login: string }[];
  }[];
  // A word from an open issue's title, and its label where it has one, so the query narrows by both;
  // one with someone assigned, so the picture shows a found row keeps them.
  const issues = open.filter((i) => i.pull_request === undefined);
  const issue =
    issues.find((i) => i.assignees.length > 0 && i.labels.length > 0) ??
    issues.find((i) => i.assignees.length > 0) ??
    issues[0];
  check("an open issue to find", issue !== undefined, open.length);
  if (issue === undefined) return;
  const word =
    issue.title.split(/\s+/).find((t) => /^[a-z]{5,}$/i.test(t)) ??
    issue.title.split(/\s+/)[0] ??
    "";
  const label = issue.labels[0]?.name;

  await page.goto(`${base}/${REPO}/issues`);
  const box = page.locator("#issues-q");
  check(
    "the box says the list is open issues",
    (await box.inputValue()) === "is:open",
    await box.inputValue(),
  );
  // Typed as a person would: after what's there, then Enter.
  await box.click();
  await page.keyboard.press("End");
  await page.keyboard.type(
    ` ${word}${label === undefined ? "" : ` label:"${label}"`}`,
  );
  await Promise.all([page.waitForURL(/[?&]q=/), page.keyboard.press("Enter")]);
  for (let t = Date.now(); Date.now() - t < 30_000;) {
    if ((await page.locator(".issue-row").count()) > 0) break;
    await page.waitForTimeout(500);
    await page.reload();
  }
  check(
    "the query finds the issue",
    (await page.getByText(issue.title).count()) > 0,
    word,
  );
  const closed =
    (await page
      .locator('nav[aria-label="Issue state"] a', { hasText: "Closed" })
      .getAttribute("href")) ?? "";
  check(
    "the Closed tab keeps the word",
    decodeURIComponent(closed.replaceAll("+", " ")).includes(`${word}`),
    closed,
  );
  if (issue.assignees.length > 0)
    check(
      "the found row names who it's assigned to",
      (await page
        .getByText(`Assigned to ${issue.assignees[0]?.login ?? ""}`)
        .count()) > 0,
      issue.assignees[0]?.login,
    );
  const at = page.url();

  for (const colorScheme of ["light", "dark"] as const)
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await page.goto(`${base}/${REPO}/issues`);
      await shot(`issues-list-${String(width)}-${colorScheme}`);
      await page.goto(at);
      await shot(`issues-query-${String(width)}-${colorScheme}`);
    }
}
