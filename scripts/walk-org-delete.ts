// Deletes an organization and restores it, signed in as mara on the seeded team (scripts/look.ts --walk,
// githost#362): harbor's General settings, its Delete confirmation with what it stops, its working agents
// stopped first, the typed name,
// Your organizations after, harbor's page while it's deleted, its Restore confirmation, and harbor back.
// Only made-up people and repositories.
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const main = (): Promise<string> => page.locator("main").innerText();
  const says = async (what: string, words: string): Promise<void> => {
    const text = await main();
    check(what, text.includes(words), text.slice(0, 1500));
  };
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  await page.goto(base + "/orgs/harbor/settings");
  await page.getByRole("link", { name: "Delete harbor…" }).click();
  await says(
    "the confirmation says what stops",
    "Everything in harbor stops now.",
  );
  await says("and what stays", "Not harbor's, so it stays:");
  await four("org-delete-confirm");

  // Its working agents stop first, and the page comes back to the confirmation, Delete still there.
  await page.getByRole("button", { name: /^Stop its .*first$/ }).click();
  await says(
    "it says they're told to stop",
    "harbor's working agents are being told to stop and push their work.",
  );
  const quiet = async (): Promise<boolean> => {
    await page.goto(base + "/orgs/harbor/settings?confirm=delete#danger");
    return (
      (await page
        .getByRole("button", { name: /^Stop its .*first$/ })
        .count()) === 0
    );
  };
  const began = Date.now();
  let stopped = await quiet();
  while (!stopped && Date.now() - began < 90_000) {
    await page.waitForTimeout(1_000);
    stopped = await quiet();
  }
  check(
    "every working agent was told, so nothing is left to stop first",
    stopped,
    `${String(Date.now() - began)} ms`,
  );
  await says("and it says they're pushing their work", "Stopping already:");
  await four("org-delete-stopping");

  // A wrong name changes nothing.
  await page.fill("#verify", "harbour");
  await page.getByRole("button", { name: "Delete harbor" }).click();
  await says("a wrong name is refused", "Type harbor to delete it.");

  await page.goto(base + "/orgs/harbor/settings?confirm=delete#danger");
  await page.fill("#verify", "harbor");
  await page.getByRole("button", { name: "Delete harbor" }).click();
  await says("it lands on Your organizations", "harbor is deleted.");
  await four("org-deleted-list");

  // Its repositories are found by nobody.
  const repo = await fetch(base + "/api/v3/repos/harbor/host", {
    headers: { Authorization: "Bearer " + seed.token },
  });
  check("its repository answers 404", repo.status === 404, repo.status);

  await page.goto(base + "/harbor");
  await says("its page says who deleted it", "Deleted by you");
  await four("org-deleted-page");
  await page.getByRole("link", { name: "Restore harbor…" }).click();
  await says(
    "Restore says what comes back",
    "every agent stopped until someone starts it",
  );
  await four("org-restore-confirm");
  await page.getByRole("button", { name: "Restore harbor" }).click();
  await says("it's restored", "harbor is restored.");
  const back = await fetch(base + "/api/v3/repos/harbor/host", {
    headers: { Authorization: "Bearer " + seed.token },
  });
  check("its repository is found again", back.status === 200, back.status);
  await four("org-restored");
}
